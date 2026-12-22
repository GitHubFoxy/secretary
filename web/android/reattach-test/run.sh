#!/bin/bash
set -euo pipefail
candidate=HEAD
negative=
if [[ $# -gt 0 && $1 != --negative ]]; then
  candidate=$1
  shift
fi
if [[ $# == 2 && $1 == --negative && -n $2 ]]; then
  negative=$(git rev-parse --verify --end-of-options "$2^{commit}")
elif [[ $# != 0 ]]; then
  echo 'Использование: run.sh [ревизия] [--negative старая-ревизия]' >&2
  exit 2
fi
candidate=$(git rev-parse --verify --end-of-options "$candidate^{commit}")

# SDK, Gradle cache and web dependencies must already be present. No downloads.
: "${ANDROID_HOME:?}" "${GRADLE_USER_HOME:?}" "${WEB_MODULES:?}" "${JAVA_HOME:?}"
work=$(mktemp -d /tmp/composer-test.XXXXXXXX)
echo "Results: $work/results"
mkdir "$work"/{home,results}
cp -r "$(dirname "$0")" "$work/fixture"
cp -a --reflink=auto "$GRADLE_USER_HOME" "$work/gradle"
archive() {
  local rev=$1 sha=$2
  mkdir "$work/$rev"
  echo "$sha" >"$work/results/$rev.sha"
  git archive "$sha" web | tar x -C "$work/$rev"
  cp -a --reflink=auto "$WEB_MODULES" "$work/$rev/web/node_modules"
}
archive candidate "$candidate"
if [[ -n $negative ]]; then archive negative "$negative"; fi
readlink /proc/self/ns/net >"$work/host-net"
bwrap --clearenv --unshare-user --unshare-net --unshare-pid --die-with-parent \
  --ro-bind / / --tmpfs /tmp --bind "$work" "$work" \
  --ro-bind "$ANDROID_HOME" /tmp/sdk --ro-bind "$JAVA_HOME" /tmp/jdk \
  --dev /dev --dev-bind /dev/kvm /dev/kvm --proc /proc --chdir "$work" \
  --setenv HOME "$work/home" --setenv ANDROID_HOME /tmp/sdk --setenv JAVA_HOME /tmp/jdk \
  --setenv GRADLE_USER_HOME "$work/gradle" --setenv PATH "/tmp/jdk/bin:/usr/bin:/bin" \
  --setenv JAVA_TOOL_OPTIONS "-Duser.home=$work/home" --setenv CAPACITOR_TELEMETRY_DISABLED 1 \
  --setenv ANDROID_SERIAL emulator-5584 --setenv LANG C.UTF-8 \
  --tmpfs /run --ro-bind "$work/host-net" /run/reattach-host-net \
  bash fixture/avd.sh 2>&1 | tee "$work/results/run.log"
