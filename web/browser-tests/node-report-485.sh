#!/usr/bin/env bash
# From repo root: WEB_MODULES=... PLAYWRIGHT_CORE=... bash web/browser-tests/node-report-485.sh SHA [screenshots-dir]
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git archive "${1:?target commit}" | tar -x -C "$tmp"
cp web/browser-tests/node-report-485.{py,cjs} "$tmp/web/browser-tests/"
shots=0
if [[ -n ${2:-} ]]; then
  shots=1
  mkdir "$tmp/screenshots"
fi
bwrap --unshare-net --unshare-pid --die-with-parent --clearenv \
  --ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/lib /lib64 --symlink usr/bin /bin \
  --ro-bind /etc/fonts /etc/fonts --proc /proc --dev /dev --tmpfs /tmp \
  --bind "$tmp" /repo --chdir /repo --ro-bind "$(command -v bun)" /tools/bun \
  --ro-bind "${WEB_MODULES:-$PWD/web/node_modules}" /repo/web/node_modules \
  --ro-bind "${PLAYWRIGHT_CORE:?path to playwright-core}" /repo/node_modules/playwright-core \
  --setenv SAVE_SHOTS "$shots" --setenv HOME /tmp/home --setenv PATH /tools:/usr/bin --setenv LANG C.UTF-8 \
  bash -ec 'mkdir "$HOME"; (cd web && node node_modules/vite/bin/vite.js build --configLoader runner --logLevel error); timeout 180 node web/browser-tests/node-report-485.cjs'
if [[ $shots == 1 ]]; then
  mkdir -p "$2"
  cp "$tmp"/screenshots/*.png "$2/"
fi
