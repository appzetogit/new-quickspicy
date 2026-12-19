#!/bin/bash
# What www.quickspicy.in shows, on the server: the old website or the
# "update the app" page (deploy/old-domain).
#
#   switch-old-domain.sh update    everyone sees the update page
#   switch-old-domain.sh customers customers see it; old restaurant and rider
#                                  screens stay, to finish the last orders
#   switch-old-domain.sh old       back to the old website
#
# Takes effect at once and only touches this one site. A config nginx refuses
# is put back.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SITE=/srv/old-quick/nginx-site.conf
OLD=/srv/old-quick/nginx-site-old-website.conf

case "${1:-}" in update|customers|old) ;; *) sed -n '2,12p' "$0"; exit 1 ;; esac

# Keep the old website's config the first time, before anything replaces it.
[ -f "$OLD" ] || { grep -q 'root /srv/old-quick/web;' "$SITE" && cp "$SITE" "$OLD"; }
BEFORE=$(mktemp)
cp "$SITE" "$BEFORE"
if [ "$1" != old ]; then
  install -d /srv/old-quick/update
  install -m 644 "$HERE/old-domain/app-update.html" "$HERE/../Frontend/public/brand/logo-full.svg" /srv/old-quick/update/
  mv /srv/old-quick/update/logo-full.svg /srv/old-quick/update/app-update-logo.svg
  cp "$HERE/old-domain/nginx-site-$1.conf" "$SITE"
else
  cp "$OLD" "$SITE"
fi
if ! nginx -t 2> /dev/null; then cp "$BEFORE" "$SITE"; echo "nginx refused it, nothing changed"; exit 1; fi
systemctl reload nginx
echo "www.quickspicy.in now shows: $1"
