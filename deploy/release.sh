#!/usr/bin/env bash
# Runs on the server. Puts one build live, and returns to the previous one if it doesn't become healthy.
#
#   release.sh <app folder> <environment> <commit> [deletions]
#
# Deletions: "declared" accepts what the SQL files announce (refused on production), or give exact names.
# The app folder contains:
#   shared/.env, shared/secrets, shared/storage   stay the same between releases
#   releases/                                     the last five builds
#   current                                       points to the running build
#   deploy.log                                    what this script said, also when the connection was lost
set -euo pipefail

APP_DIR=${1:?app folder}
TARGET=${2:?environment}
COMMIT=${3:?commit}
DELETIONS=${4:-}
read -r -a PM2 <<< "${PM2_COMMAND:-pm2}"
KEEP=5
WAIT_SECONDS=${WAIT_SECONDS:-60}

say() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }
setting() { sed -n "s/^$1=//p" "$APP_DIR/shared/.env" | tail -n 1 | tr -d "\"'\r"; }

[ -f "$APP_DIR/shared/.env" ] || fail "$APP_DIR/shared/.env is missing. See docs/deploy.md"
# Once started, it finishes, also when the connection to GitHub is lost. Otherwise its next message would stop it
# halfway, with a broken version live and nobody to bring the old one back.
trap '' HUP
exec > >(tee -p -a "$APP_DIR/deploy.log") 2>&1
exec 9> "$APP_DIR/.deploy.lock"
flock -n 9 || fail 'Another deploy is running on this server'

APP_ENV=$(setting APP_ENV)
PORT=$(setting PORT)
PORT=${PORT:-4000}
# A wrong secret in GitHub must not put a dev build on production. "staging_cebu" is a staging server.
[ "${TARGET%%_*}" = "$APP_ENV" ] || fail "This server is \"$APP_ENV\", but the deploy is for \"$TARGET\""
NEW="$APP_DIR/releases/$(date -u +%Y%m%d%H%M%S)-${COMMIT:0:12}"
OLD=$(readlink -e "$APP_DIR/current" || true)
LIVE=no
TRIAL=

# Anything that goes wrong before the switch leaves the running version untouched.
cleanup() {
  if [ -n "$TRIAL" ]; then kill "$TRIAL" 2> /dev/null || true; fi
  if [ "$LIVE" = no ]; then rm -rf "$NEW"; fi
}
trap cleanup EXIT

# Logins, codes from authenticator apps and the history all depend on the right time.
if [ "$(timedatectl show --property=NTPSynchronized --value 2> /dev/null)" = no ]; then
  say 'Warning: the clock of this server is not kept right. Run: sudo timedatectl set-ntp true'
fi

say "$(date -u +'%F %T') UTC: preparing ${COMMIT:0:12} for $APP_ENV"
mkdir -p "$NEW" "$APP_DIR/shared/storage"
mkdir -p -m 700 "$APP_DIR/shared/secrets"
tar -xzf "$APP_DIR/incoming/release.tar.gz" -C "$NEW"
grep -q "\"commit\":\"$COMMIT\"" "$NEW/release.json" || fail "The uploaded build is not $COMMIT"
for name in .env storage secrets; do
  if [ -e "$APP_DIR/shared/$name" ]; then ln -sfn "$APP_DIR/shared/$name" "$NEW/$name"; fi
done
cd "$NEW"
npm ci --omit=dev --no-audit --no-fund
node dist/cli/keys-rotate.js --if-missing

say 'Database changes in this release'
node dist/cli/db-migrate.js --plan
if [ "$APP_ENV" != dev ]; then
  say 'Backing up the database'
  node dist/cli/db-backup.js
fi
confirmed=()
if [ "$DELETIONS" = declared ]; then
  confirmed=(--accept-declared)
else
  for name in $DELETIONS; do confirmed+=(--delete "$name"); done
fi
say 'Updating the database'
node dist/cli/db-migrate.js "${confirmed[@]}"

# True once the API on a port answers three times in a row with the wanted build, a working database and Redis.
# After the switch ("live") the worker on this server must run the wanted build too.
healthy() {
  local wanted=$1 port=$2 mode=$3 good=0 answer
  for _ in $(seq 1 "$WAIT_SECONDS"); do
    answer=$(curl -s --max-time 5 "http://127.0.0.1:$port/health/ready" || true)
    if [[ "$answer" == *'"status":"ok"'* && "$answer" == *"\"commit\":\"$wanted\""* ]] &&
      [[ "$mode" = trial || "$answer" == *"\"workerCommit\":\"$wanted\""* ]]; then
      good=$((good + 1))
      [ "$good" -ge 3 ] && return 0
    else
      good=0
    fi
    sleep 1
  done
  printf 'Last answer: %s\n' "${answer:-none}"
  return 1
}

free_port() {
  local port
  while :; do
    port=$((20000 + RANDOM % 10000))
    (exec 3<> "/dev/tcp/127.0.0.1/$port") 2> /dev/null || { echo "$port"; return; }
  done
}

# PM2 stops the old processes even when the new ones crash. So the new build must first prove itself on a
# spare port, while the running version keeps serving everyone.
say 'Trying the new version on a spare port'
TRIAL_PORT=$(free_port)
# Without 9>&- it would hold the lock if it ever outlived this script.
PORT=$TRIAL_PORT HOST=127.0.0.1 node dist/main-api.js > trial.log 2>&1 9>&- &
TRIAL=$!
passed=yes
healthy "$COMMIT" "$TRIAL_PORT" trial || passed=no
kill "$TRIAL" 2> /dev/null || true
wait "$TRIAL" 2> /dev/null || true
TRIAL=
if [ "$passed" = no ]; then
  tail -n 20 trial.log
  fail "${COMMIT:0:12} doesn't start properly. The running version was not touched"
fi

switch_to() {
  # Renaming a link is one step, so there is no moment without a running version.
  ln -sfn "$1" "$APP_DIR/current.next"
  mv -Tf "$APP_DIR/current.next" "$APP_DIR/current"
  "${PM2[@]}" startOrReload "$APP_DIR/current/ecosystem.config.cjs" --update-env 9>&-
}

say 'Starting the new version'
LIVE=yes
if switch_to "$NEW" && healthy "$COMMIT" "$PORT" live; then
  "${PM2[@]}" save > /dev/null
  find "$APP_DIR/releases" -mindepth 1 -maxdepth 1 -type d -print0 | sort -rz |
    tail -z -n "+$((KEEP + 1))" | xargs -0 -r rm -rf
  say "${COMMIT:0:12} is live on $APP_ENV"
  exit 0
fi

[ -n "$OLD" ] || fail 'The new version is not healthy, and there is no earlier version to return to'
say 'The new version is not healthy. Returning to the previous one'
switch_to "$OLD"
LIVE=no
old_commit=$(sed -n 's/.*"commit":"\([^"]*\)".*/\1/p' "$OLD/release.json")
healthy "$old_commit" "$PORT" live || fail 'The previous version is not healthy either. Someone must look at this server now'
fail "Returned to ${old_commit:0:12}. The release of ${COMMIT:0:12} failed"
