#!/usr/bin/env bash
# Sets up (or updates) the lead engine on one Linux server: Ubuntu 22.04 or 24.04, or Amazon Linux
# 2023, on the existing server or an AWS t4g.small in Mumbai (design 9). Safe to run again: each step
# checks what is already there. Run as root from the unpacked repository:
#
#   sudo bash ops/deploy/setup.sh                    install or update, then the go/no-go check
#   sudo bash ops/deploy/setup.sh --no-start         install, but start nothing: neither services nor schedule
#
# The database is checked before anything on the server is replaced: if it does not hold the new
# release's schema, the script asks for the admin connection string, or stops and leaves the running
# release exactly as it was.
#
# It never writes secrets: /opt/ai-lead-engine/.env comes from AWS Parameter Store
# (ops/deploy/env_from_ssm.sh) or is copied in by hand, mode 600, owner leadengine.
set -euo pipefail

APP=/opt/ai-lead-engine
USER_NAME=leadengine
LOGS=/var/log/leadengine
SRC="$(cd "$(dirname "$0")/../.." && pwd)"
START=1
[[ "${1:-}" == "--no-start" ]] && START=0

say() { printf '\n== %s\n' "$*"; }
need_root() { [[ $EUID -eq 0 ]] || { echo "run as root (sudo)"; exit 2; }; }
need_root

say "packages"
if command -v apt-get >/dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl git unzip python3 python3-venv python3-pip logrotate cron util-linux >/dev/null
  # The data side needs Python 3.11.5 or newer (a security floor in its dependencies). Ubuntu 22.04 ships
  # 3.10, and its python3.11 package is a 3.11.0 release candidate, so there 3.12 comes from the
  # deadsnakes PPA, the usual source of newer Pythons for Ubuntu. 24.04 ships 3.12 and needs nothing.
  if ! python3 -c 'import sys; sys.exit(sys.version_info < (3, 11, 5))' && ! command -v python3.12 >/dev/null; then
    apt-get install -y -qq software-properties-common >/dev/null
    add-apt-repository -y ppa:deadsnakes/ppa >/dev/null
    apt-get update -qq
    apt-get install -y -qq python3.12 python3.12-venv >/dev/null
  fi
  if ! command -v node >/dev/null || [[ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]]; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
    apt-get install -y -qq nodejs >/dev/null
  fi
elif command -v dnf >/dev/null; then
  # one package per line of thought: a missing nodejs22 must not stop Python, cron or logrotate going in
  dnf install -y -q ca-certificates curl git unzip python3.11 python3.11-pip logrotate cronie util-linux >/dev/null
  if ! command -v node >/dev/null || [[ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]]; then
    dnf install -y -q nodejs22 >/dev/null || dnf install -y -q nodejs >/dev/null
    # AL2023's nodejs22 installs node-22 and npm-22; the units and the cron call plain node and npm
    for b in node npm npx; do
      if ! command -v "$b" >/dev/null && command -v "$b-22" >/dev/null; then ln -sf "$(command -v "$b-22")" "/usr/local/bin/$b"; fi
    done
  fi
  systemctl enable --now crond >/dev/null
else
  echo "neither apt-get nor dnf found: install Node.js 22 and Python 3.11+ by hand, then run again"; exit 2
fi
command -v node >/dev/null || { echo "Node.js was not installed: install Node.js 22 by hand, then run again"; exit 2; }
command -v flock >/dev/null || { echo "flock (util-linux) is missing: the schedule needs it"; exit 2; }
# env_from_ssm.sh reads the settings with the AWS CLI, and cron copies backups and exports to S3 with it.
# Ubuntu 24.04 has no package for it, so it comes from AWS itself.
if ! command -v aws >/dev/null; then
  TMP_AWS="$(mktemp -d)"
  if curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-$(uname -m).zip" -o "$TMP_AWS/aws.zip" &&
     unzip -q "$TMP_AWS/aws.zip" -d "$TMP_AWS" && "$TMP_AWS/aws/install" --update >/dev/null; then
    aws --version
  else
    echo "note: the AWS CLI could not be installed: write $APP/.env by hand, and backups stay on this server"
  fi
  rm -rf "$TMP_AWS"
fi
PY=""
for c in python3.13 python3.12 python3.11 python3; do
  if command -v "$c" >/dev/null && "$c" -c 'import sys; sys.exit(sys.version_info < (3, 11, 5))'; then PY="$(command -v "$c")"; break; fi
done
[[ -n "$PY" ]] || { echo "Python 3.11.5 or newer is needed and was not found: install it, then run again"; exit 2; }
echo "node $(node -v), $($PY --version)"

say "time zone"
# the schedule's times are IST; Ubuntu's cron ignores CRON_TZ, so the server itself keeps IST
timedatectl set-timezone Asia/Kolkata 2>/dev/null || ln -sf /usr/share/zoneinfo/Asia/Kolkata /etc/localtime

say "user and folders"
id "$USER_NAME" >/dev/null 2>&1 || useradd --system --create-home --shell /usr/sbin/nologin "$USER_NAME"
mkdir -p "$APP" "$LOGS" "$APP/data"
if [[ -f "$APP/.env" ]]; then chmod 600 "$APP/.env"; chown "$USER_NAME:$USER_NAME" "$APP/.env"; fi

if [[ -f "$APP/.env" ]]; then
  say "database"
  # In production .env connects as lead_engine_app, which may not change the schema, so this only checks it.
  # The check runs from a copy of the new release: until it passes, the server keeps the old one.
  NEXT="$(mktemp -d)"
  trap 'rm -rf "$NEXT"' EXIT
  tar -C "$SRC" --exclude='*/node_modules' -cf - services schema config | tar -C "$NEXT" -xf -
  ln -s "$APP/.env" "$NEXT/.env"
  chown -R "$USER_NAME:$USER_NAME" "$NEXT"
  sudo -u "$USER_NAME" bash -c "cd $NEXT/services && npm ci --omit=dev --no-audit --no-fund --silent"
  schema_check() { sudo -u "$USER_NAME" bash -c "cd $NEXT/services && node src/cli.js migrate --check"; }
  code=0; schema_check || code=$?
  if [[ $code -eq 3 ]]; then
    # a laptop or a fresh server whose .env holds an admin login can migrate as it is
    sudo -u "$USER_NAME" bash -c "cd $NEXT/services && node src/cli.js migrate" >/dev/null 2>&1 || true
    code=0; schema_check >/dev/null || code=$?
  fi
  if [[ $code -eq 3 && -t 0 ]]; then
    echo "The login in .env may not change the schema. Paste the admin connection string (ops/mongodb-access.md)."
    read -rsp "It is not shown and not stored; press Enter to stop instead: " ADMIN_URI; echo
    if [[ -n "$ADMIN_URI" ]]; then
      MONGODB_URI="$ADMIN_URI" sudo --preserve-env=MONGODB_URI -u "$USER_NAME" bash -c "cd $NEXT/services && node src/cli.js migrate --role" || true
      unset ADMIN_URI
      code=0; schema_check || code=$?
    fi
  fi
  if [[ $code -ne 0 ]]; then
    if [[ $code -eq 3 ]]; then echo "The database does not hold this release's schema."; else echo "The database could not be checked (see above)."; fi
    echo "The code, services and schedule on this server were not changed: a release that was running still is."
    echo "To go on, run this script again from a terminal, with the admin connection string at hand."
    exit 1
  fi
fi

say "code"
if [[ "$SRC" != "$APP" ]]; then
  # copy the code, never the local data, secrets, installed packages, history or private papers
  tar -C "$SRC" --exclude=./data --exclude=./.env --exclude=./.git --exclude=./design --exclude=./docs/handouts --exclude=./docs/legal \
      --exclude=./ops/legal --exclude=./ops/founder_conversations.csv --exclude='*/node_modules' --exclude='*/.venv' --exclude='*/__pycache__' \
      -cf - . | tar -C "$APP" -xf -
fi
# systemd's append: opens the log files as root; made here first, they stay the service user's
for f in worker pages admin; do touch "$LOGS/$f.log"; done
chown -R "$USER_NAME:$USER_NAME" "$APP" "$LOGS"
# data holds vendor answers with directors' names and addresses, the outbox and the backups; the logs name companies
chmod 750 "$APP" "$LOGS"
chmod 700 "$APP/data"

say "Node.js services"
sudo -u "$USER_NAME" bash -c "cd $APP/services && npm ci --omit=dev --no-audit --no-fund --silent"

say "Python data side"
# a .venv on an older Python, or one an interrupted run left without pip, is made again
sudo -u "$USER_NAME" bash -c "cd $APP/ingest && { [[ -x .venv/bin/pip ]] && .venv/bin/python -c 'import sys; sys.exit(sys.version_info < (3, 11, 5))' || { rm -rf .venv && $PY -m venv .venv; }; }"
# the exact versions in requirements.txt, each checked against its hash, then the package itself
sudo -u "$USER_NAME" bash -c "cd $APP/ingest && .venv/bin/pip install -q --upgrade pip && .venv/bin/pip install -q --require-hashes -r requirements.txt && .venv/bin/pip install -q --no-deps -e ."

say "systemd services"
for unit in worker pages admin; do
  install -m 644 "$APP/ops/deploy/leadengine-$unit.service" "/etc/systemd/system/leadengine-$unit.service"
done
systemctl daemon-reload

say "logs"
install -m 644 "$APP/ops/deploy/logrotate.conf" /etc/logrotate.d/leadengine

if [[ -f "$APP/.env" ]]; then
  if [[ $START -eq 1 ]]; then
    say "schedule and services"
    install -m 644 "$APP/ops/deploy/leadengine.cron" /etc/cron.d/leadengine
    systemctl enable --now leadengine-worker leadengine-pages leadengine-admin
    systemctl restart leadengine-worker leadengine-pages leadengine-admin
    sleep 3
    systemctl --no-pager --lines=0 status leadengine-worker leadengine-pages leadengine-admin || true
  fi
  say "go/no-go check"
  sudo -u "$USER_NAME" bash -c "cd $APP/services && node src/cli.js preflight --live" || true
  echo
  echo "Done. The go/no-go check above lists what is still missing; nothing is sent while OUTREACH_TRANSPORT=outbox."
else
  echo
  echo "Installed. There is no $APP/.env yet, so nothing was started: run ops/deploy/env_from_ssm.sh or copy it in"
  echo "(see .env.example), then run this script again."
fi
