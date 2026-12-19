#!/bin/bash
# Nightly backup of the new Quick Spicy: the PostgreSQL database and the
# uploaded photos, into /root/nq-backups/nightly/<date>/.
#
# Installed as /usr/local/bin/nq-backup.sh and run by root's crontab; a change
# here must be copied there. Old backups are removed only after a good new one,
# so a run of failures never eats the last copy.
#
# Restore:
#   createdb -O newquick <db>     (as postgres)
#   pg_restore --exit-on-error -d <db> database.dump     (as postgres)
#   cp -a photos/. /var/www/new-quick-uploads/
set -euo pipefail
umask 077
# cron gives a PATH without /usr/sbin, where runuser is.
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
cd /

DB=newquick
PHOTOS=/var/www/new-quick-uploads
ROOT=/root/nq-backups/nightly
KEEP_DAYS=14
MIN_TABLES=50

log() { echo "$(date -Is) $*"; }

mkdir -p "$ROOT"
exec 9> "$ROOT/.lock"
flock -n 9 || { log "SKIP: another backup is running"; exit 1; }

NAME=$(date +%Y%m%d-%H%M%S)
TMP="$ROOT/.partial-$NAME"
trap 'code=$?; if [ $code -ne 0 ]; then log "FAILED (exit $code): no backup made"; rm -rf "$TMP"; fi' EXIT
mkdir "$TMP"

# Unchanged photos are hard links to the previous backup, so a day costs only
# what is new.
LAST=$(find "$ROOT" -maxdepth 1 -type d -name '20*' | sort | tail -1)

runuser -u postgres -- pg_dump -Fc "$DB" > "$TMP/database.dump"

# Reads the dump's own contents: a cut-off or empty file does not pass.
TABLES=$(pg_restore --list "$TMP/database.dump" | grep -c ' TABLE DATA ')
if [ "$TABLES" -lt "$MIN_TABLES" ]; then
  log "ABORT: only $TABLES tables in the dump"
  exit 1
fi

rsync -a ${LAST:+--link-dest="$LAST/photos"} "$PHOTOS/" "$TMP/photos/"

mv "$TMP" "$ROOT/$NAME"
log "OK: $TABLES tables ($(du -h "$ROOT/$NAME/database.dump" | cut -f1)), $(find "$ROOT/$NAME/photos" -type f | wc -l) photos in $ROOT/$NAME"

find "$ROOT" -maxdepth 1 -type d -name '20*' -mtime +"$KEEP_DAYS" -exec rm -rf {} +
