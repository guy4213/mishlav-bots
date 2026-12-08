#!/usr/bin/env bash
# Auto-deploy on the DigitalOcean server: run every minute by mishlav-deploy.timer.
# New commit on origin/main -> wait while the phone line has a call (/healthz "busy") -> stop mishlav-bots right
# away (no dialer, no line: no call can start while the code changes) -> pull, npm ci when the lockfile changed ->
# start it again (also when the update failed). Nothing new: exits after one `git fetch`.
set -euo pipefail

APP_DIR=/opt/mishlav-bots
HEALTH=http://127.0.0.1:8787/healthz
cd "$APP_DIR"

git fetch -q origin main
local_sha=$(git rev-parse HEAD)
remote_sha=$(git rev-parse origin/main)
[ "$local_sha" = "$remote_sha" ] && exit 0

# a call right now: try again next minute (an app that does not answer is deployed anyway - maybe the fix)
if curl -fsS --max-time 5 "$HEALTH" 2>/dev/null | grep -q '"busy":true'; then
  echo "new commit ${remote_sha:0:7} waits: a call is on the line"
  exit 0
fi

echo "deploying ${local_sha:0:7} -> ${remote_sha:0:7}: $(git log -1 --format=%s origin/main)"
systemctl stop mishlav-bots
trap 'systemctl start mishlav-bots' EXIT # back up whatever happens below
git merge -q --ff-only origin/main
if ! git diff --quiet "$local_sha" HEAD -- package-lock.json; then
  echo "package-lock.json changed: npm ci"
  npm ci --include=dev --no-audit --no-fund --loglevel=error
fi
echo "deployed $(git log -1 --format='%h %s')"
