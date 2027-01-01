#!/usr/bin/env bash
# The previous application gets the same bench and simulated hardware, but
# only the harness can use them. Compare against its actual Session.send.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
out=$(mktemp -d /tmp/virtual-devices.XXXXXXXX)
echo "Результаты в $out"
for version in cffa2b5928a8f862aeed4983789ad4723b30c752 HEAD; do
  mkdir "$out/$version"
  git archive "$version" server | tar -xf - -C "$out/$version"
  git archive HEAD server/{device-actions,virtual-devices}.ts scripts/bench-virtual-devices.ts |
    tar -xf - -C "$out/$version"
  git rev-parse "$version" > "$out/$version/sha"
  args=()
  if [[ $version != HEAD ]]; then args=(--baseline); fi
  env -i PATH="$PATH" HOME="$out" bun "$out/$version/scripts/bench-virtual-devices.ts" "${1:-30}" "${args[@]}" |
    tee "$out/$version/results.jsonl"
done
