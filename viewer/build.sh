#!/bin/sh
# Builds the viewer on Vercel (project shscan-viewer-test, root directory "viewer").
set -e
rm -rf vv out
git clone -q https://github.com/Kitware/VolView vv
cd vv
git checkout -q 66543cf
git apply --exclude=src/assets/shscan-logo.png ../volview-shscan.patch
cp ../shscan-logo.png src/assets/
npm ci
npx vite build --base=/viewer/
cd ..
mkdir -p out
cp -r vv/dist out/viewer
find out -name "*.map" -delete
printf '<!DOCTYPE html><meta http-equiv="refresh" content="0;url=/viewer/">' > out/index.html
