#!/usr/bin/env bash
# Run once on a new server, after the first deploy has uploaded its files. Creates the database and its logins.
#
#   bash /srv/shop/incoming/first-time.sh /srv/shop            an empty database
#   bash /srv/shop/incoming/first-time.sh /srv/shop BACKUP     with the data of a backup, after a server was lost
#
# Asks for the MySQL administrator's password. It is used once and not saved.
# When MySQL is on another server, put FROM_HOST=<address of this server> in front, and the new logins only work
# from there.
set -euo pipefail
APP_DIR=${1:?app folder}
BACKUP=${2:+$(realpath -e "$2")}
[ -f "$APP_DIR/shared/.env" ] || { echo "Create $APP_DIR/shared/.env first. See docs/deploy.md" >&2; exit 1; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tar -xzf "$APP_DIR/incoming/release.tar.gz" -C "$work"
cd "$work"
ln -s "$APP_DIR/shared/.env" .env
npm ci --omit=dev --no-audit --no-fund
read -rp 'MySQL administrator [root]: ' DB_ADMIN_USER
read -rsp 'Password: ' DB_ADMIN_PASSWORD
echo
DB_ADMIN_USER=${DB_ADMIN_USER:-root} DB_ADMIN_PASSWORD=$DB_ADMIN_PASSWORD \
  node dist/cli/db-create.js ${FROM_HOST:+--from-host "$FROM_HOST"}
if [ -n "$BACKUP" ]; then node dist/cli/db-restore.js --live --file "$BACKUP"; fi
echo 'Done. Start the deploy again.'
