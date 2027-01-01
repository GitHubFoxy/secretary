"""Run from the Core root on macOS or Linux. No owner data or harness required."""
import http.client
import json
import os
import resource
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

BUN = shutil.which("bun")
SEED = """
import {openDatabase, writeEvent} from './server/database';
const db = openDatabase(process.env.HOME + '/.secretary/secretary.sqlite');
const event = {type:'tool_result', content:'я'.repeat(8192)};
db.transaction(() => {
  for (let i = 0; i < Number(process.env.ROWS); i++) writeEvent(db, 1, event);
})();
db.close();
"""


def limits():
    resource.setrlimit(resource.RLIMIT_CPU, (8, 9))


def measure(env):
    names = ["SECRETARY_PORT", "SECRETARY_MCP_PORT", "SECRETARY_PREVIEW_PORT"]
    sockets = [socket.socket() for _ in names]
    for name, sock in zip(names, sockets):
        sock.bind(("127.0.0.1", 0))
        env[name] = str(sock.getsockname()[1])
    for sock in sockets:
        sock.close()
    start = time.monotonic()
    proc = subprocess.Popen([BUN, "--no-env-file", "server/index.ts"], env=env,
                            preexec_fn=limits, stdout=subprocess.DEVNULL)
    try:
        while time.monotonic() - start < 10:
            rss = subprocess.check_output(["ps", "-o", "rss=", "-p", str(proc.pid)])
            if int(rss) > 512 * 1024:
                raise RuntimeError("RSS exceeded 512 MiB")
            conn = http.client.HTTPConnection("127.0.0.1", env["SECRETARY_PORT"], timeout=.05)
            try:
                conn.request("GET", "/health")
                response = conn.getresponse()
                if response.status == 200 and json.load(response) == {"ok": True, "app": "secretary"}:
                    elapsed = time.monotonic() - start
                    break
            except OSError:
                pass
            finally:
                conn.close()
            time.sleep(.005)
        else:
            raise TimeoutError("/health")
    finally:
        os.kill(proc.pid, 9)
        _, status, usage = os.wait4(proc.pid, 0)
        proc.returncode = os.waitstatus_to_exitcode(status)
    mib = usage.ru_maxrss / (1024 ** 2 if sys.platform == "darwin" else 1024)
    print(f"{env['ROWS']} {elapsed * 1000:.0f} {mib:.1f}", flush=True)


print("rows health_ms peak_RSS_MiB")
for rows in (0, 2048, 8192):
    with tempfile.TemporaryDirectory() as home:
        Path(home, ".secretary").mkdir()
        env = dict(HOME=home, PATH="/usr/bin:/bin", ROWS=str(rows),
                   SECRETARY_HARNESSES="opencode", SECRETARY_OPENCODE_MODELS="orcarouter/free")
        subprocess.run([BUN, "--no-env-file", "-e", SEED], env=env,
                       preexec_fn=limits, timeout=15, check=True)
        for _ in range(3):
            measure(env)
