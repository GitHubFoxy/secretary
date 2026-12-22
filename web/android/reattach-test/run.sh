#!/bin/bash
set -euo pipefail
# SDK, Gradle cache and web dependencies must already be present. No downloads.
: "${ANDROID_HOME:?}" "${GRADLE_USER_HOME:?}" "${WEB_MODULES:?}" "${JAVA_HOME:?}"
work=$(mktemp -d /tmp/composer-test.XXXXXXXX)
echo "Results: $work/results"
mkdir "$work"/{home,results}
cp -r "$(dirname "$0")" "$work/fixture"
cp -a --reflink=auto "$GRADLE_USER_HOME" "$work/gradle"
for rev in 2a9233d 75bd480; do
  mkdir "$work/$rev"
  git rev-parse "$rev^{commit}" >"$work/results/$rev.sha"
  git archive "$rev" web | tar x -C "$work/$rev"
  cp -a --reflink=auto "$WEB_MODULES" "$work/$rev/web/node_modules"
done
bwrap --unshare-user --unshare-net --unshare-pid --die-with-parent \
  --ro-bind / / --tmpfs /tmp --bind "$work" "$work" \
  --ro-bind "$ANDROID_HOME" /tmp/sdk --ro-bind "$JAVA_HOME" /tmp/jdk \
  --dev /dev --dev-bind /dev/kvm /dev/kvm --proc /proc --chdir "$work" \
  --setenv HOME "$work/home" --setenv ANDROID_HOME /tmp/sdk --setenv JAVA_HOME /tmp/jdk \
  --setenv GRADLE_USER_HOME "$work/gradle" --setenv PATH "/tmp/jdk/bin:/usr/bin:/bin" \
  --setenv JAVA_TOOL_OPTIONS "-Duser.home=$work/home" --setenv CAPACITOR_TELEMETRY_DISABLED 1 \
  --setenv ANDROID_SERIAL emulator-5584 --unsetenv ADB_SERVER_SOCKET --unsetenv ANDROID_AVD_HOME \
  --unsetenv ANDROID_USER_HOME --unsetenv ANDROID_SDK_HOME --unsetenv ANDROID_SDK_ROOT \
  bash fixture/avd.sh 2>&1 | tee "$work/results/run.log"
