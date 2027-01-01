#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
git archive HEAD server scripts/bench-protocol-devices.ts | tar -xf - -C "$dir"
bwrap --unshare-all --die-with-parent --clearenv --ro-bind /usr /usr \
  --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib /lib64 \
  --dev /dev --proc /proc --tmpfs /tmp --dir /tmp/home --ro-bind "$dir" /project \
  --ro-bind "$(command -v bun)" /tools/bun --setenv DEVICE_SANDBOX offline \
  --setenv HOME /tmp/home --setenv PATH /tools:/usr/bin --chdir /project \
  bun scripts/bench-protocol-devices.ts "${1:-30}"
