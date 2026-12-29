#!/usr/bin/env bash
# Linux, Bun, ffmpeg, bwrap. Только закоммиченные файлы и локальные модели.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
models=${1:?Укажите каталог с подкаталогами asr и tts}
output=$(mktemp -d /tmp/secretary-audio.XXXXXXXX)
echo "Результаты в $output"
mkdir "$output/code"
git archive HEAD server web/src scripts tests/voice{,4}-heldout.{json,sha256} | tar -xf - -C "$output/code"
git rev-parse HEAD > "$output/revision"
printf '127.0.0.1 localhost\n' > "$output/hosts"
printf 'test:x:%s:%s:test:/tmp/home:/bin/bash\n' "$(id -u)" "$(id -g)" > "$output/passwd"
audio() {
  local asset
  local -a mounts=()
  for asset in asr/gigaam asr/sherpa-onnx-offline tts/piper tts/ru_RU-dmitri-medium.onnx{,.json}; do
    mounts+=(--ro-bind "$models/$asset" "/tmp/home/.secretary/$asset")
  done
  bwrap --unshare-all --die-with-parent --clearenv --ro-bind /usr /usr \
    --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib /lib64 \
    --ro-bind "$output/passwd" /etc/passwd --ro-bind "$output/hosts" /etc/hosts \
    --dev /dev --proc /proc --tmpfs /tmp --dir /tmp/home "${mounts[@]}" \
    --bind "$output" /run --ro-bind "$output/code" /project \
    --ro-bind "$(command -v bun)" /tools/bun --setenv SECRETARY_TEST_LOCAL_AUDIO 1 \
    --setenv HOME /tmp/home --setenv PATH /tools:/usr/bin --chdir /project bun "$@"
}
if [[ ${3:-} == devices ]]; then
  audio scripts/bench-voice-ws.ts --devices /run/devices
  exit
fi
(cd "$output/code" && sha256sum -c tests/voice{,4}-heldout.sha256)
if [[ ${3:-} == paired ]]; then
  mkdir "$output/base"
  git archive 839f3c29a686d723b1ca3ec7586845f667a4804c server web/src scripts | tar -xf - -C "$output/base"
  cp "$output/code/scripts/bench-voice-ws.ts" "$output/base/scripts/"
  for corpus in voice voice4; do
    file="tests/$corpus-heldout.json"
    audio scripts/voice-samples.ts "$file" "/run/$corpus"
    for variant in base code; do
      audio "/run/$variant/scripts/bench-knowledge-heldout.ts" "$file" "/run/$corpus/results.json" |
        tee "$output/$corpus-$variant.jsonl"
    done
  done
  audio scripts/bench-voice-ws.ts --paired /run/base /run/paired "${2:-30}"
  exit
fi
audio scripts/voice-samples.ts tests/voice-heldout.json /run/samples
audio scripts/bench-knowledge-heldout.ts tests/voice-heldout.json /run/samples/results.json | tee "$output/paired.jsonl"
audio scripts/bench-voice-ws.ts "${2:-3}" /run | tee "$output/channels.jsonl"
