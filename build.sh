#!/bin/sh
# Cloudflare Pages build step (Build command: sh build.sh · Output directory: site)
# Stamps every "file.js?v=…" / "file.css?v=…" in the pages with this commit, so browsers
# always fetch the newest scripts and styles right after an update — no refresh needed.
set -e
V=$(printf '%s' "${CF_PAGES_COMMIT_SHA:-$(date +%s)}" | cut -c1-8)
sed -i -E "s/([A-Za-z0-9_.-]+\.(css|js))\?v=[0-9A-Za-z]+/\1?v=$V/g" site/*.html
echo "Stamped site/*.html with v=$V"

# Pictures used by the TEU look get a tag made from their contents: when a picture changes its address changes too,
# so nobody sees a new layout with an old saved picture. Unchanged pictures keep their address and stay saved.
for f in site/img/teu/*; do
  n=$(basename "$f"); h=$(cksum < "$f" | cut -d' ' -f1)
  sed -i "s#url(img/teu/$n)#url(img/teu/$n?v=$h)#g" site/teu.css
done
echo "Tagged TEU pictures"
