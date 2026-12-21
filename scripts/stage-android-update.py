"""Stage an already signed APK for the private Secretary Host. No signing keys needed."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


def inspect(path):
    def tool(name, *args):
        return subprocess.check_output([name, *args, str(path)], text=True)

    certs = re.findall(r"^Signer #\d+ certificate SHA-256 digest: ([a-f0-9]{64})$",
                       tool("apksigner", "verify", "--print-certs"), re.M)
    badging = tool("aapt", "dump", "badging")
    package = re.match(r"package: name='ru\.scrtrbot\.app' versionCode='(\d+)' versionName='([A-Za-z0-9][A-Za-z0-9._+-]{0,63})'", badging)
    if not package or not certs or "application-debuggable" in badging or "split='" in badging.splitlines()[0]:
        sys.exit("Нужен подписанный единый release APK Secretary")
    return int(package[1]), package[2], sorted(certs)


if len(sys.argv) != 3:
    sys.exit("stage-android-update.py TRUSTED_PREVIOUS.apk NEW.apk")
old, new = map(Path, sys.argv[1:])
if not 0 < new.stat().st_size <= 150 * 1024 * 1024:
    sys.exit("Недопустимый размер APK")
previous, _, trusted = inspect(old)
os.umask(0o077)
folder = Path.home() / ".secretary" / "android-updates"
folder.mkdir(mode=0o700, parents=True, exist_ok=True)
manifest = folder / "current.json"
with tempfile.TemporaryDirectory(dir=folder) as temp:
    apk = Path(temp) / "new.apk"
    shutil.copyfile(new, apk)
    code, name, signers = inspect(apk)
    if signers != trusted or code <= previous:
        sys.exit("Подпись не совпадает или версия не новее установленной")
    with apk.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    metadata = dict(versionCode=code, versionName=name, sha256=digest, size=apk.stat().st_size)
    staged = Path(temp) / "current.json"
    staged.write_text(json.dumps(metadata))
    with (folder / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if manifest.exists() and code <= json.loads(manifest.read_text())["versionCode"]:
            sys.exit("Версия не новее доступной")
        apk.replace(folder / (digest + ".apk"))
        staged.replace(manifest)
    print(f"Secretary {name} ({code}) SHA-256 {digest}")
