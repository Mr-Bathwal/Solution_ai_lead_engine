#!/usr/bin/env bash
# Sets up (or updates) the lead engine on one Linux server: Ubuntu 22.04 or 24.04, or Amazon Linux
# 2023, on the existing server or an AWS t4g.small in Mumbai (design 9). Safe to run again: each step
# checks what is already there. Run as root from the unpacked repository:
#
#   sudo bash ops/deploy/setup.sh                    install or update, then the go/no-go check
#   sudo bash ops/deploy/setup.sh --no-start         install, but leave the services stopped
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
  apt-get install -y -qq ca-certificates curl git python3 python3-venv python3-pip logrotate cron util-linux >/dev/null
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
  dnf install -y -q ca-certificates curl git python3.11 python3.11-pip logrotate cronie util-linux >/dev/null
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
# cron copies backups and exports to S3 with the AWS CLI; it is only needed once BACKUP_S3_URI is set
command -v aws >/dev/null || echo "note: the AWS CLI is not installed; backups stay on this server until it is (ops/deploy/README.md)"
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
if [[ "$SRC" != "$APP" ]]; then
  # copy the code, never the local data, secrets or installed packages
  tar -C "$SRC" --exclude=./data --exclude=./.env --exclude='*/node_modules' --exclude='*/.venv' --exclude='*/__pycache__' -cf - . | tar -C "$APP" -xf -
fi
# systemd's append: opens the log files as root; made here first, they stay the service user's
for f in worker pages admin; do touch "$LOGS/$f.log"; done
chown -R "$USER_NAME:$USER_NAME" "$APP" "$LOGS"
if [[ -f "$APP/.env" ]]; then chmod 600 "$APP/.env"; chown "$USER_NAME:$USER_NAME" "$APP/.env"; else echo "no $APP/.env yet: run ops/deploy/env_from_ssm.sh or copy it in (see .env.example)"; fi

say "Node.js services"
sudo -u "$USER_NAME" bash -c "cd $APP/services && npm ci --omit=dev --no-audit --no-fund --silent"

say "Python data side"
# a .venv left on an older Python (an earlier run with a 3.11.0 release candidate) is made again
sudo -u "$USER_NAME" bash -c "cd $APP/ingest && { [[ -x .venv/bin/python ]] && .venv/bin/python -c 'import sys; sys.exit(sys.version_info < (3, 11, 5))' || { rm -rf .venv && $PY -m venv .venv; }; }"
# the exact versions in requirements.txt, each checked against its hash, then the package itself
sudo -u "$USER_NAME" bash -c "cd $APP/ingest && .venv/bin/pip install -q --upgrade pip && .venv/bin/pip install -q --require-hashes -r requirements.txt && .venv/bin/pip install -q --no-deps -e ."

say "systemd services"
for unit in worker pages admin; do
  install -m 644 "$APP/ops/deploy/leadengine-$unit.service" "/etc/systemd/system/leadengine-$unit.service"
done
systemctl daemon-reload

say "schedule and logs"
install -m 644 "$APP/ops/deploy/leadengine.cron" /etc/cron.d/leadengine
install -m 644 "$APP/ops/deploy/logrotate.conf" /etc/logrotate.d/leadengine

if [[ -f "$APP/.env" ]]; then
  say "database"
  # In production .env connects as lead_engine_app, which may not change the schema. So this only
  # checks it; a release that changes schema/collections.json needs one migrate with the admin login.
  if sudo -u "$USER_NAME" bash -c "cd $APP/services && node src/cli.js migrate --check"; then
    :
  else
    # a laptop or a fresh server whose .env still holds an admin login can migrate here
    sudo -u "$USER_NAME" bash -c "cd $APP/services && node src/cli.js migrate" >/dev/null 2>&1 || true
    if ! sudo -u "$USER_NAME" bash -c "cd $APP/services && node src/cli.js migrate --check" >/dev/null; then
      echo "The database does not hold this release's schema, and the login in .env may not change it."
      echo "Run, with the admin connection string (ops/mongodb-access.md):"
      echo "  cd $APP/services && sudo -u $USER_NAME env MONGODB_URI='<admin uri>' node src/cli.js migrate --role"
      echo "then run this script again. The services are left as they were."
      START=0
    fi
  fi
  if [[ $START -eq 1 ]]; then
    say "starting"
    systemctl enable --now leadengine-worker leadengine-pages leadengine-admin
    systemctl restart leadengine-worker leadengine-pages leadengine-admin
    sleep 3
    systemctl --no-pager --lines=0 status leadengine-worker leadengine-pages leadengine-admin || true
  fi
  say "go/no-go check"
  sudo -u "$USER_NAME" bash -c "cd $APP/services && node src/cli.js preflight --live" || true
fi
echo
echo "Done. The go/no-go check above lists what is still missing; nothing is sent while OUTREACH_TRANSPORT=outbox."
