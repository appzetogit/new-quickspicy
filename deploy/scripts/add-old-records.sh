#!/bin/bash
# Adds what the old app recorded after the 19 Dec 2026 18:15 copy to the new
# app, replacing nothing. Safe to run again: finished orders are added once.
#
#   add-old-records.sh practice    into a throwaway copy of the live database
#   add-old-records.sh live        backs up, then adds to the live database
#
# See Backend/scripts/add-old-records.mjs.
set -euo pipefail
umask 077
export PATH=/opt/node22/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
MODE=${1:-}
case "$MODE" in practice|live) ;; *) sed -n '2,9p' "$0"; exit 1 ;; esac
BEFORE_JSON=/root/backups/move-copy-20261219-181534/json
W=/root/backups/add-old-$MODE-$(date +%Y%m%d-%H%M%S)
mkdir -p "$W/json"
URI=$(cat /root/.mongo-app-uri)
export PGBASE="postgresql://newquick:$(cat /root/.secrets/newquick-db.pass)@127.0.0.1:5432"
pgdo() { (cd / && runuser -u postgres -- "$@"); }
cleanup() { for d in nq_old_before nq_old_now nq_old_practice; do pgdo dropdb --if-exists $d 2> /dev/null || true; done; }
trap cleanup EXIT
cleanup

COLLECTIONS="users userwallets restaurants menus orders ordersettlements payments deliveries deliverywallets restaurantwallets outlettimings zones restaurantcommissions withdrawalrequests deliverywithdrawalrequests admincategorymanagements safetyemergencies"
OPEN_ORDERS=$(mongosh --quiet "$URI" --eval 'print(db.orders.find({createdAt:{$gt:new Date("2026-12-18T12:45:00Z")},status:{$nin:["delivered","cancelled"]}}).toArray().map(o=>o.orderId).join(","))' | tail -1)
export OPEN_ORDERS
for c in $COLLECTIONS; do mongoexport --quiet --uri="$URI" -c "$c" -o "$W/json/$c.jsonl"; done

cd "$(dirname "${BASH_SOURCE[0]}")/../../Backend"
pgdo pg_dump -Fc newquick > "$W/newquick-before.dump"
pg_restore --list "$W/newquick-before.dump" > /dev/null
build() {
  pgdo createdb -O newquick "$1"
  pgdo pg_restore --exit-on-error -d "$1" < /root/backups/move-copy-20261219-181534/newquick-before.dump
  DATABASE_URL="$PGBASE/$1" node scripts/migrate-old-quickspicy.mjs "$2" --target-db="$1" --media-base=https://api-new.quickspicy.in/uploads/old --report="$W/$1" --apply > "$W/$1.log" 2>&1
}
build nq_old_before "$BEFORE_JSON" & A=$!
build nq_old_now "$W/json" & B=$!
wait $A; wait $B
export BEFORE=nq_old_before NOW=nq_old_now TARGET=newquick
if [ "$MODE" = practice ]; then
  TARGET=nq_old_practice
  pgdo createdb -O newquick $TARGET
  pgdo pg_restore --exit-on-error -d $TARGET < "$W/newquick-before.dump"
  node scripts/add-old-records.mjs --apply
  echo "-- a second run must add nothing"
fi
node scripts/add-old-records.mjs --apply
echo "Backup and reports: $W"
