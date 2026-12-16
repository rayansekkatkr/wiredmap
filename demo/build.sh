#!/bin/sh
# Builds the live demo: a map of portfolio2, with explanations already written.
#
#   sh demo/build.sh <portfolio2 at the commit in eval/portfolio2.truth.json> <output folder>
#
# Fails when a scanner change leaves an explanation out of date, so the demo never goes live half empty.
set -eu
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp demo/explanations.json "$work/explanations.json"
node dist/cli.js map "$1" --out "$work" > "$work/log" || { cat "$work/log"; exit 1; }
cat "$work/log"
if ! grep -q '^0 item(s) still have no explanation' "$work/log"; then
  echo "demo/explanations.json is out of date. Update the entries listed above." >&2
  exit 1
fi
mkdir -p "$2"
cp "$work/map.html" "$2/index.html"
