#!/bin/sh
# Builds the website: the page in website/, and under demo/ a map of portfolio2 with explanations already written.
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
mkdir -p "$2/demo" "$2/fonts"
cp -R website/* docs/images/request-flow.png "$2/"
for font in barlow-latin-400 barlow-latin-600 jetbrains-mono-latin-400; do
  cp "node_modules/@fontsource/${font%%-latin*}/files/$font-normal.woff2" "$2/fonts/"
done
# A map is named after its project. This one also has to say what it is to people who come from a search.
head='<title>Live map of a Next.js app, made with Wiredmap</title><meta name="description" content="Follow each route of a real Next.js app to the tables and services it reaches, with the line of code that proves each link."><link rel="canonical" href="https://rayansekkatkr.github.io/wiredmap/demo/">'
sed -e "s|<title>[^<]*</title>|$head|" -e '/^<body>$/r demo/about.html' "$work/map.html" > "$2/demo/index.html"
for expected in '<title>Live map' '<h1 id="about">Live map'; do
  grep -q "$expected" "$2/demo/index.html" || { echo "The map has no place for $expected" >&2; exit 1; }
done
# The date of the last commit that changed each page. A shallow clone does not know it.
entry() { echo "  <url><loc>https://rayansekkatkr.github.io/wiredmap/$1</loc><lastmod>$(git log -1 --format=%cs -- $2)</lastmod></url>"; }
{
  echo '<?xml version="1.0" encoding="UTF-8"?>'
  echo '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
  entry "" website/index.html
  entry review-ai-pull-requests/ website/review-ai-pull-requests/index.html
  entry demo/ "demo/about.html demo/explanations.json viewer"
  echo '</urlset>'
} > "$2/sitemap.xml"
if grep '<lastmod></lastmod>' "$2/sitemap.xml"; then echo "Commit these pages first: the sitemap gives the date of their last commit." >&2; exit 1; fi
