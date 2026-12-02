#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
bun run test
# Never publish into web/dist or trigger an update of a live client.
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
(cd web && ./node_modules/.bin/vite build --outDir "$stage" --emptyOutDir)
