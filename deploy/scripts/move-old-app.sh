#!/bin/bash
# Moves the old Quick Spicy data into the new app, on the server that runs both.
#
#   move-old-app.sh practice [migration options]
#       Fresh export into a throwaway database. The old app is only read and the
#       live database is only dumped. Run it again right before going live.
#   move-old-app.sh copy --yes-replace-live [migration options]
#       Fills the new app with the old data while the old app keeps taking
#       orders. Nothing real may be created in the new app until "live" is run:
#       each run replaces everything the last one wrote.
#   move-old-app.sh live --yes-replace-live [migration options]
#       The final move. Stops the old app, exports, backs up, stops the new app,
#       migrates, starts the new app. On any failure the live database is as it
#       was (the migration is one transaction) and both apps are started again.
#
# Migration options: see Backend/scripts/migrate-old-quickspicy.mjs, e.g.
#   --restaurants=settled|carry  --owed=<csv>  --rider-cash=carry|zero
#
# Copy and live replace the new app's customers, restaurants, riders, orders,
# zones and cohorts. Admins, settings, fees, pages and banners stay.
set -euo pipefail
umask 077
export PATH=/opt/node22/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

MODE=${1:-}
shift || true
case "$MODE" in
  practice) ;;
  copy|live) [ "${1:-}" = "--yes-replace-live" ] || { echo "STOP: $MODE needs --yes-replace-live"; exit 1; }; shift ;;
  *) sed -n '2,21p' "$0"; exit 1 ;;
esac

NEW=/var/www/new-quick
OLD=/var/www/Quick-spicy/backend
UPLOADS=/var/www/new-quick-uploads
MEDIA=https://api-new.quickspicy.in/uploads/old
COLLECTIONS="users userwallets restaurants menus orders ordersettlements payments deliveries deliverywallets restaurantwallets outlettimings zones restaurantcommissions withdrawalrequests deliverywithdrawalrequests admincategorymanagements safetyemergencies"
W=/root/backups/move-$MODE-$(date +%Y%m%d-%H%M%S)
PRACTICE_DB=nq_move_practice
mkdir -p "$W/json"
exec > >(tee "$W/run.log") 2>&1
say() { echo "[$(date +%H:%M:%S)] $*"; }
URI=$(cat /root/.mongo-app-uri)
PG="postgresql://newquick:$(cat /root/.secrets/newquick-db.pass)@127.0.0.1:5432"

OLD_STOPPED=0; NEW_STOPPED=0; DONE=0
finish() {
  local code=$?
  if [ "$MODE" = practice ] && [ -z "${KEEP_DB:-}" ]; then
    (cd / && runuser -u postgres -- dropdb --if-exists "$PRACTICE_DB") || true
  fi
  if [ "$NEW_STOPPED" = 1 ]; then pm2 start nq-api nq-socket nq-scheduler nq-worker > /dev/null && say "new app started"; fi
  if [ "$DONE" = 0 ] && [ "$OLD_STOPPED" = 1 ]; then pm2 start backend > /dev/null && say "old app started again"; fi
  [ "$DONE" = 1 ] && say "FINISHED. Log and reports: $W" && return
  say "FAILED (exit $code). The live database was not changed. Log: $W/run.log"
}
trap finish EXIT

[ "$(df --output=avail -BG / | tail -1 | tr -dc 0-9)" -ge 5 ] || { say "STOP: under 5 GB of disk free"; exit 1; }

if [ "$MODE" = live ]; then
  say "Stopping the old app, so no order lands after the export"
  pm2 stop backend > /dev/null; OLD_STOPPED=1
fi

say "Old orders from the last 24 hours that are still open:"
OPEN=$(mongosh --quiet "$URI" --eval 'print(db.orders.countDocuments({createdAt:{$gt:new Date(Date.now()-864e5)},status:{$nin:["delivered","cancelled"]}}))' | tail -1)
say "  $OPEN"
if [ "$MODE" = live ] && [ "$OPEN" != 0 ]; then say "STOP: finish or cancel them in the old app first"; exit 1; fi

say "Exporting the old data"
for c in $COLLECTIONS; do mongoexport --quiet --uri="$URI" -c "$c" -o "$W/json/$c.jsonl"; done
say "  orders $(wc -l < "$W/json/orders.jsonl"), customers $(wc -l < "$W/json/users.jsonl")"

if [ "$MODE" != practice ]; then
  say "Stopping the new app"
  NEW_STOPPED=1; pm2 stop nq-api nq-socket nq-scheduler nq-worker > /dev/null
fi
say "Backing up the new database"
(cd / && runuser -u postgres -- pg_dump -Fc newquick) > "$W/newquick-before.dump"
pg_restore --list "$W/newquick-before.dump" > /dev/null

cd "$NEW/Backend"
if [ "$MODE" = practice ]; then
  (cd / && runuser -u postgres -- dropdb --if-exists "$PRACTICE_DB" && runuser -u postgres -- createdb -O newquick "$PRACTICE_DB" && runuser -u postgres -- pg_restore --exit-on-error -d "$PRACTICE_DB" < "$W/newquick-before.dump")
  DATABASE_URL="$PG/$PRACTICE_DB" node scripts/migrate-old-quickspicy.mjs "$W/json" --target-db="$PRACTICE_DB" --media-base="$MEDIA" --report="$W/report" --apply "$@"
else
  DATABASE_URL="$PG/newquick" node scripts/migrate-old-quickspicy.mjs "$W/json" --target-db=newquick --live --backup="$W/newquick-before.dump" --media-base="$MEDIA" --report="$W/report" --apply "$@"
  DONE=1
  # Queued jobs and cached lists point at rows that no longer exist.
  redis-cli -n 5 --rdb "$W/redis-before.rdb" > /dev/null || true
  redis-cli -n 5 flushdb > /dev/null || say "WARNING: clear Redis db 5 by hand"
fi

say "Copying photos that are not there yet"
while IFS= read -r f; do if [ -f "$OLD/$f" ]; then printf '%s\n' "$f"; fi; done < "$W/report/media-files.txt" > "$W/photos.txt"
rsync -a --files-from="$W/photos.txt" --chmod=D755,F644 "$OLD/" "$UPLOADS/old/" || say "WARNING: photo copy did not finish, run this line again"
say "  $(find "$UPLOADS/old" -type f | wc -l) photos, $(( $(wc -l < "$W/report/media-files.txt") - $(wc -l < "$W/photos.txt") )) missing in the old app"
DONE=1
