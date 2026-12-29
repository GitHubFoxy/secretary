#!/usr/bin/env bash
# Build the trusted public main only. Never compile the current PR checkout.
set -euo pipefail
[[ -z ${CI:-}${GITHUB_ACTIONS:-} && $# == 1 && ! -e $1 && ! -L $1 ]] || {
  echo 'Укажите новый путь для APK. Только ручная сборка вне CI.' >&2
  exit 2
}
: "${ANDROID_HOME:?}" "${JAVA_HOME:?}" "${WEB_MODULES:?}"
[[ $(realpath "$WEB_MODULES") != "$(git rev-parse --show-toplevel)"/* ]] || {
  echo 'Укажите доверенный WEB_MODULES вне checkout.' >&2
  exit 2
}
gradle=${GRADLE_USER_HOME:-$HOME/.gradle}
base=$(git rev-parse --verify refs/remotes/origin/main^{commit})
echo "origin/main $base"
work=$(mktemp -d /tmp/route-build.XXXXXXXX)
trap 'rm -r -- "$work"' EXIT
mkdir -p "$work"/{home,gradle/caches}
git archive "$base" web | tar x -C "$work"
cp -a --reflink=auto "$(realpath "$WEB_MODULES")" "$work/web/node_modules"
cp -a --reflink=auto "$gradle/wrapper" "$work/gradle/"
cp -a --reflink=auto "$gradle/caches/modules-2" "$work/gradle/caches/"
bwrap --clearenv --unshare-user --unshare-net --unshare-pid --die-with-parent \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib /lib64 \
  --ro-bind /etc /etc --dev /dev --proc /proc --tmpfs /tmp --bind "$work" /work \
  --ro-bind "$ANDROID_HOME/platforms" /sdk/platforms --ro-bind "$ANDROID_HOME/build-tools" /sdk/build-tools \
  --ro-bind "$ANDROID_HOME/platform-tools" /sdk/platform-tools --ro-bind "$ANDROID_HOME/licenses" /sdk/licenses \
  --ro-bind "$JAVA_HOME" /jdk --setenv JAVA_HOME /jdk --setenv JAVA_TOOL_OPTIONS -Duser.home=/work/home \
  --setenv HOME /work/home --setenv ANDROID_HOME /sdk --setenv GRADLE_USER_HOME /work/gradle \
  --setenv PATH /jdk/bin:/usr/bin --setenv CAPACITOR_TELEMETRY_DISABLED 1 --setenv LANG C.UTF-8 \
  --chdir /work/web bash -eu <<'BUILD'
mkdir -p dist
echo test >dist/index.html
node node_modules/@capacitor/cli/bin/capacitor sync android
cd android
mkdir -p app/src/debug/java
cp reattach-test/RouteActivity.kt app/src/debug/java/
cp reattach-test/AndroidManifest.xml app/src/debug/
bash gradlew --offline --no-daemon --max-workers=2 -Pkotlin.compiler.execution.strategy=in-process :app:assembleDebug
BUILD
install -m 600 "$work/web/android/app/build/outputs/apk/debug/app-debug.apk" "$1"
sha256sum "$1"
