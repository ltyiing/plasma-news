#!/bin/sh
set -eu

rm -rf dist
mkdir -p dist/public dist/lib dist/data
cp server.js run.sh package.json dist/
cp -R public/. dist/public/
cp -R lib/. dist/lib/
cp -R data/. dist/data/
chmod 755 dist/run.sh
