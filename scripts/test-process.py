"""Linux: reap test fixtures even if setsid detached them from their parent."""
import ctypes
import os
from pathlib import Path
import signal
import subprocess
import sys

PR_SET_CHILD_SUBREAPER = 36
if ctypes.CDLL(None).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
    raise RuntimeError("prctl(PR_SET_CHILD_SUBREAPER) failed")

children = Path(f"/proc/self/task/{os.getpid()}/children")


def cancel(signum, frame):
    raise SystemExit(128 + signum)


signal.signal(signal.SIGTERM, cancel)
try:
    child = subprocess.Popen(sys.argv[1:])
    while True:
        pid, status = os.wait()
        if pid == child.pid:
            child.returncode = os.waitstatus_to_exitcode(status)
            sys.exit(child.returncode)
finally:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    # After each parent exits, its remaining children become our own.
    while direct := children.read_text().split():
        for pid in direct:
            try:
                os.kill(int(pid), signal.SIGKILL)
            except ProcessLookupError:
                pass
        os.wait()
