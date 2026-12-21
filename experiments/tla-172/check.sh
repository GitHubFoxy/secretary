#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
tmp=$(mktemp -d /tmp/tla-172.XXXXXXXX)
trap 'rm -rf "$tmp"' EXIT
box=(bwrap --unshare-all --die-with-parent --new-session --clearenv
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64
  --proc /proc --dev /dev --tmpfs /tmp --dir /tmp/home --setenv HOME /tmp/home
  --setenv PATH /usr/bin --bind "$tmp" /work --chdir /work)
"${box[@]}" --share-net --ro-bind /etc/resolv.conf /etc/resolv.conf --ro-bind /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt \
  npm install --ignore-scripts --no-audit --no-fund --no-update-notifier tla@0.0.22
cp session.tla.ts check.mjs "$tmp/"
"${box[@]}" node check.mjs
