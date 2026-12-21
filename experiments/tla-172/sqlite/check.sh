#!/usr/bin/env bash
# Run the same scenario against two disposable copies of the public baseline.
set -euo pipefail
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
bun=$(command -v bun)
git -C ../../.. archive 235f9e31d536fcedfff4a8ac9bb6bf451c116a28 server | tar -x -C "$tmp"
cp scenario.ts "$tmp/server/"
run() {
  (cd "$tmp/server" && env -i HOME="$tmp" TMPDIR="$tmp" "$bun" scenario.ts "$1")
}
run legacy
(cd "$tmp" && git apply - < "$OLDPWD/restart.patch")
run fixed
