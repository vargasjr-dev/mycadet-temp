#!/usr/bin/env bash
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/assemble-snapshot.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$work"
app=clients/docs/.next/server/app
mkdir -p "$app/docs/topic" clients/docs/public/docs clients/docs/.next/static
for page in index pricing docs docs/topic/intro _not-found; do
  echo "$page" > "$app/$page.html"
done
touch "$app/docs/topic/route.js" clients/docs/public/docs/logo.svg clients/docs/.next/static/chunk.js
GITHUB_SHA=test bash "$script"
cd docs-frontend-site
test -s index.html && test -s pricing.html || exit 1
test -s docs/topic/intro.html
test ! -e docs/topic/route.js
test -s 404.html
test -f docs/logo.svg
test -f _next/static/chunk.js
