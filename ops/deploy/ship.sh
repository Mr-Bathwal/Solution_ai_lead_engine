#!/usr/bin/env bash
# Copies one release from this laptop to the server and runs the set-up there (Git Bash on Windows works:
# it needs only git, tar and ssh). What goes is exactly the last commit: never the local data, .env, private
# papers or a change that was not committed, so the server always runs something the repository can show.
#
#   bash ops/deploy/ship.sh ubuntu@<server> [--no-start]
set -euo pipefail
HOST="${1:?usage: ship.sh user@server [--no-start]}"
shift
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
STAGE="/tmp/ai-lead-engine-$(date +%Y%m%d%H%M%S)"
RELEASE="$(git -C "$ROOT" log -1 --format='%h %cs %s')"

if [[ -n "$(git -C "$ROOT" status --porcelain)" ]]; then
  echo "note: these changes are not committed, so they are not shipped:"
  git -C "$ROOT" status --short
fi
echo "shipping $RELEASE"
# autocrlf off: on Windows, git would otherwise write the scripts with line endings Linux cannot run
# shellcheck disable=SC2029  # $STAGE is this side's name for the folder, on purpose
git -C "$ROOT" -c core.autocrlf=false archive --format=tar.gz HEAD | ssh "$HOST" "umask 077 && mkdir -p $STAGE && tar -xzf - -C $STAGE"
# shellcheck disable=SC2029
printf '%s\n' "$RELEASE" | ssh "$HOST" "cat > $STAGE/RELEASE"
echo "running the set-up on $HOST"
# the unpacked copy is removed whether or not the set-up went through; run ship.sh again to repeat it
ssh -t "$HOST" "sudo bash $STAGE/ops/deploy/setup.sh $*; code=\$?; rm -rf $STAGE; exit \$code"
