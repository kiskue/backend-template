#!/usr/bin/env bash
# Tests the scripts in deploy/ with stand-ins for npm, node, pm2 and curl.
set -uo pipefail
script="$(cd "$(dirname "$0")/../.." && pwd)/deploy/release.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
app="$work/app"
mkdir -p "$work/bin" "$app/shared" "$app/incoming"
printf 'APP_ENV=production\nPORT=4000\n' > "$app/shared/.env"

# Each stand-in writes what it was asked to do. Files named broken-* make it fail.
#   broken-trial-<commit>   the build doesn't start on the spare port
#   broken-live-<commit>    the build starts there, but not after the switch
#   broken-worker-<commit>  the API works after the switch, but the worker doesn't
cat > "$work/bin/npm" <<'STUB'
#!/usr/bin/env bash
mkdir -p node_modules
STUB
cat > "$work/bin/node" <<'STUB'
#!/usr/bin/env bash
echo "node $*" >> "$LOG"
[[ "$*" == *db-migrate.js* && "$*" != *--plan* && -f "$WORK/broken-migration" ]] && exit 1
[[ "$*" == *db-backup.js* && -f "$WORK/broken-backup" ]] && exit 1
[[ "$*" == *main-api.js* ]] && { echo $$ >> "$WORK/trials"; exec sleep 60; }
exit 0
STUB
cat > "$work/bin/pm2" <<'STUB'
#!/usr/bin/env bash
echo "pm2 $*" >> "$LOG"
STUB
cat > "$work/bin/curl" <<'STUB'
#!/usr/bin/env bash
if [[ "$*" == *:4000/* ]]; then kind=live build="$APP_DIR/current"; else kind=trial build=$(ls -d "$APP_DIR"/releases/* | sort | tail -n 1); fi
commit=$(sed -n 's/.*"commit":"\([^"]*\)".*/\1/p' "$build/release.json")
worker=$commit
[ -f "$WORK/broken-worker-$commit" ] && worker=old
[ "$kind" = trial ] && worker=old
[ -f "$WORK/broken-$kind-$commit" ] && echo '{"status":"unavailable"}' || echo "{\"status\":\"ok\",\"commit\":\"$commit\",\"workerCommit\":\"$worker\"}"
STUB
chmod +x "$work/bin/"*
export PATH="$work/bin:$PATH" LOG="$work/log" WORK="$work" APP_DIR="$app" WAIT_SECONDS=4

prepare() { # prepare <commit>: what GitHub uploads
  local build="$work/build"
  rm -rf "$build" && mkdir -p "$build/dist/cli"
  echo "{\"commit\":\"$1\"}" > "$build/release.json"
  tar -czf "$app/incoming/release.tar.gz" -C "$build" .
  : > "$LOG"
}
release() { # release <commit> [deletions]
  prepare "$1"
  bash "$script" "$app" "${TARGET:-production}" "$@" > "$work/output" 2>&1
}
live() { sed -n 's/.*"commit":"\([^"]*\)".*/\1/p' "$app/current/release.json"; }
interrupted() { # Stops a deploy while it tries the new version. True when that version stops too.
  prepare "$1"
  : > "$work/trials"
  bash "$script" "$app" production "$1" > "$work/output" 2>&1 &
  local deploy=$!
  until [ -s "$work/trials" ]; do sleep 0.2; done
  kill "$deploy"
  wait "$deploy"
  sleep 0.5
  ! kill -0 "$(cat "$work/trials")" 2> /dev/null
}
failures=0
check() { # check <description> <command...>
  if "${@:2}"; then echo "ok    $1"; else echo "FAIL  $1"; sed 's/^/      /' "$work/output"; failures=$((failures + 1)); fi
}

touch "$work/broken-live-a0"
release a0; check 'a first release that fails leaves no link in a circle' [ "$?/$(live)" = 1/a0 ]
release aaaa; check 'first release goes live' [ "$?/$(live)" = 0/aaaa ]
check 'with a key for signing logins' grep -q 'keys-rotate.js --if-missing' "$LOG"
check 'and a backup right before the database changes' [ "$(grep -A1 'db-backup.js' "$LOG" | tail -n 1)" = 'node dist/cli/db-migrate.js' ]
check 'that all releases share, and others cannot read' [ "$(readlink "$app/current/secrets")/$(stat -c %a "$app/shared/secrets")" = "$app/shared/secrets/700" ]
release bbbb items.note; check 'second release replaces it' [ "$?/$(live)" = 0/bbbb ]
check 'deletions are passed by name' grep -q 'db-migrate.js --delete items.note' "$LOG"

touch "$work/broken-trial-c1"
release c1; check 'a build that does not start is refused' [ "$?/$(live)" = 1/bbbb ]
check 'without touching the running version' [ "$(grep -c '^pm2' "$LOG")" = 0 ]
WAIT_SECONDS=30 interrupted c1; check 'a deploy that somebody stops leaves nothing running' [ "$?" = 0 ]

touch "$work/broken-live-c2"
release c2; check 'a build that fails after the switch returns to the previous one' [ "$?/$(live)" = 1/bbbb ]
touch "$work/broken-worker-c3"
release c3; check 'a build with a broken worker returns to the previous one' [ "$?/$(live)" = 1/bbbb ]
check 'failed builds are removed' [ "$(ls "$app/releases" | grep -c -- '-c')" = 0 ]

touch "$work/broken-migration"
release dddd; check 'a failed database change never switches' [ "$?/$(live)" = 1/bbbb ]
check 'and does not touch the running version' [ "$(grep -c '^pm2' "$LOG")" = 0 ]
rm "$work/broken-migration"

touch "$work/broken-backup"
release dddd; check 'without a backup, the database is not changed' [ "$?/$(live)/$(grep -v -- --plan "$LOG" | grep -c db-migrate.js)" = 1/bbbb/0 ]
rm "$work/broken-backup"

for commit in e1 e2 e3 e4 e5 e6; do release "$commit"; sleep 1; done
check 'only the last five builds are kept' [ "$(ls "$app/releases" | wc -l)" -eq 5 ]

# Nobody reads the messages any more after the first one, as when the connection to GitHub is lost.
lose_connection() {
  prepare "$1"
  bash "$script" "$app" production "$1" 2>&1 | head -n 1 > "$work/output"
  local status=${PIPESTATUS[0]}
  sleep 0.5 # The last messages reach the file just after the script ends.
  return "$status"
}
lose_connection e7; check 'a deploy goes on when the connection is lost' [ "$?/$(live)" = 0/e7 ]
check 'and its messages are still on the server' grep -q 'e7 is live on production' "$app/deploy.log"
touch "$work/broken-live-e8"
lose_connection e8; check 'also when it has to return to the previous build' [ "$?/$(live)" = 1/e7 ]

release f1
bash "$script" "$app" production f2 > "$work/output" 2>&1; check 'a build of another commit is refused' [ "$?/$(live)" = 1/f1 ]

TARGET=staging release f3; check 'a build meant for another environment is refused' [ "$?/$(live)" = 1/f1 ]

TARGET=production_cebu release f4; check 'a second production server takes the same build' [ "$?/$(live)" = 0/f4 ]

(exec 9> "$app/.deploy.lock"; flock 9; sleep 3) & sleep 0.5
release f5; check 'two deploys at once are refused' [ "$?/$(live)" = 1/f4 ]
wait

echo backup > "$work/old.sql.gz.enc"
first_time() { # first_time [backup]
  : > "$LOG"
  (cd "$work" && printf '\nsecret\n' | bash "$(dirname "$script")/first-time.sh" "$app" "$@") > "$work/output" 2>&1
}
first_time; check 'a new server starts with an empty database' [ "$?/$(cat "$LOG")" = '0/node dist/cli/db-create.js' ]
FROM_HOST=10.0.0.5 first_time; check 'whose logins may only work from one address' [ "$?/$(cat "$LOG")" = '0/node dist/cli/db-create.js --from-host 10.0.0.5' ]
first_time old.sql.gz.enc; check 'or with the data of a backup' [ "$?/$(tail -n 1 "$LOG")" = "0/node dist/cli/db-restore.js --live --file $work/old.sql.gz.enc" ]
first_time missing; check 'but not when that backup is missing' [ "$?/$(cat "$LOG")" = 1/ ]
[ "$failures" -eq 0 ] && echo 'All deploy tests passed' || exit 1
