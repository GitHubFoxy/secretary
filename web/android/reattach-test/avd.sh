#!/bin/bash
set -euo pipefail
ip -br addr
avd=$HOME/.android/avd
mkdir -p "$avd/route.avd"
echo "path=$avd/route.avd
target=android-35" >"$avd/route.ini"
cat >"$avd/route.avd/config.ini" <<CONFIG
AvdId=route
avd.ini.displayname=route
abi.type=x86_64
hw.cpu.arch=x86_64
hw.cpu.ncore=2
hw.ramSize=2048
hw.lcd.width=640
hw.lcd.height=1280
hw.lcd.density=320
hw.keyboard=yes
hw.gpu.enabled=yes
hw.gpu.mode=swiftshader_indirect
hw.mainKeys=no
disk.dataPartition.size=4G
image.sysdir.1=system-images/android-35/default/x86_64/
tag.id=default
tag.display=Default
CONFIG
adb start-server
"$ANDROID_HOME"/emulator/emulator @route -port 5584 -no-window -no-snapshot -no-audio \
  -no-boot-anim -gpu swiftshader_indirect -no-metrics >results/emulator.log 2>&1 &
emu=$!
cleanup() {
  adb emu kill || kill "$emu" || true
  wait "$emu" || true
  adb devices
  adb kill-server
}
trap cleanup EXIT
timeout 300 adb wait-for-device
timeout 300 adb shell 'until [ "$(getprop sys.boot_completed)" = 1 ]; do sleep 1; done'
adb shell input keyevent 82
adb shell getprop ro.build.fingerprint
adb shell dumpsys webviewupdate
for rev in 2a9233d 75bd480; do
  (
    cd "$rev/web"
    mkdir -p dist
    echo test >dist/index.html
    node node_modules/@capacitor/cli/bin/capacitor sync android
  )
  bash fixture/run-case.sh "$rev"
done
grep -q 'FAIL reattached' results/2a9233d/test.log
grep -q 'FAIL route events' results/2a9233d/test.log
grep -q 'DONE failures=2$' results/2a9233d/test.log
grep -q 'DONE failures=0$' results/75bd480/test.log
