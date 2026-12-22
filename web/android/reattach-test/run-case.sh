#!/bin/bash
set -euo pipefail
source "$(dirname "$0")/guard.sh"
[[ $# == 1 && ( $1 == candidate || $1 == negative ) && -d $1 && ! -L $1 ]] || exit 2
out=$PWD/results/$1
cd "$1"
mkdir -p "$out"
debug=web/android/app/src/debug
mkdir -p "$debug/java"
cp ../fixture/RouteActivity.kt "$debug/java/"
cp ../fixture/AndroidManifest.xml "$debug/"
(
  cd web/android
  bash gradlew --offline --max-workers=3 :app:assembleDebug
) >"$out/build.log" 2>&1 || { tail -40 "$out/build.log"; exit 1; }
apk=web/android/app/build/outputs/apk/debug/app-debug.apk
sha256sum "$apk" >"$out/apk.sha256"
check_emulator
adb install -r "$apk"
adb shell am force-stop ru.scrtrbot.app
adb logcat -c
adb shell am start -W -n ru.scrtrbot.app/.RouteActivity
for i in {1..90}; do
  adb logcat -d -s RouteTest:I AndroidRuntime:E >"$out/test.log"
  if grep -Eq 'DONE|ABORT|FATAL EXCEPTION' "$out/test.log"; then break; fi
  sleep 1
done
cat "$out/test.log"
adb shell dumpsys audio >"$out/destroy-audio.txt"
grep -q 'DONE failures=' "$out/test.log"
# The Activity process must still be alive so process death cannot hide a focus leak.
adb shell pidof ru.scrtrbot.app
dump=$out/destroy-audio.txt
grep -q 'Audio Focus stack entries' "$dump"
grep -q 'abandonAudioFocus().*ru.scrtrbot.app.CallAudioRoute' "$dump"
if sed -n '/Audio Focus stack entries/,/Events log: focus commands/p' "$dump" | grep 'ru.scrtrbot.app'; then
  echo 'Focus leak after destroy' >&2
  exit 1
fi
echo 'PASS empty app focus stack after detach + destroy' | tee -a "$out/test.log"
