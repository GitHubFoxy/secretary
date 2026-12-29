#!/usr/bin/env bash
# Synthetic applications only, with an ephemeral self-signed certificate.
set -euo pipefail
umask 077
src=$(cd "$(dirname "$0")" && pwd)
out=$(mktemp -d)
echo "$out"
cd "$out"
export PATH="$ANDROID_HOME/build-tools/36.0.0:$PATH"
jar="$ANDROID_HOME/platforms/android-36/android.jar"
mkdir -p res/values out dex
echo '<resources><item type="id" name="search"/></resources>' >res/values/ids.xml
cat >AndroidManifest.xml <<'XML'
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="sample.catalog">
  <uses-sdk android:minSdkVersion="28" android:targetSdkVersion="35"/>
  <application android:theme="@android:style/Theme.Material.Light.NoActionBar">
    <activity android:name="sample.catalog.MainActivity" android:exported="true">
      <intent-filter>
        <action android:name="android.intent.action.MAIN"/>
        <category android:name="android.intent.category.LAUNCHER"/>
      </intent-filter>
    </activity>
  </application>
</manifest>
XML
keytool -genkeypair -keystore test.jks -alias test -storepass android -keypass android \
  -keyalg RSA -keysize 2048 -validity 10 -dname CN=Fixture
aapt2 compile --dir res -o res.zip
aapt2 link -I "$jar" --manifest AndroidManifest.xml --java . -o sample.apk res.zip
javac -source 8 -target 8 -classpath "$jar" -d out "$src/MainActivity.java" sample/catalog/R.java
d8 --min-api 28 --lib "$jar" --output dex out/sample/catalog/*.class
for pkg in sample.catalog sample.help sample.blocked sample.unknown; do
  aapt2 link --rename-manifest-package "$pkg" --rename-resources-package "$pkg" \
    -I "$jar" --manifest AndroidManifest.xml -o tmp.apk res.zip
  zip -j tmp.apk dex/classes.dex
  zipalign -f 4 tmp.apk "$pkg.apk"
  apksigner sign --ks test.jks --ks-pass pass:android "$pkg.apk"
  apksigner verify "$pkg.apk"
done
