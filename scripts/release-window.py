"""Wait outside Secretary. Never stop the Host or bypass the release guard."""
import argparse
import fcntl
import os
from pathlib import Path
import sqlite3
import subprocess
import time

CHECKS = {
    'running': "sessions WHERE status='running'",
    'turns': 'active_turns',
    'messages': 'pending_messages',
    'reports': 'pending_reports',
    'calls': 'voice_calls WHERE duration_ms IS NULL AND interrupted=0',
    'scheduled': 'schedules WHERE next_run BETWEEN unixepoch()*1000 AND (unixepoch()+1200)*1000',
    'jobs': 'async_jobs WHERE state=\'waiting\' OR notified=0',
}


def blockers(db):
    query = 'SELECT ' + ','.join(f'EXISTS(SELECT 1 FROM {source})' for source in CHECKS.values())
    return tuple(name for name, busy in zip(CHECKS, db.execute(query).fetchone()) if busy)


def unused(log):
    lines = log.splitlines()
    return bool(lines) and len(lines) % 2 == 0 and all(
        start.startswith('waiting ') and end == 'idle window unavailable'
        for start, end in zip(lines[::2], lines[1::2]))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('database', type=Path)
    parser.add_argument('package', type=Path)
    parser.add_argument('--seconds', required=True, type=int)
    parser.add_argument('command', nargs='+')
    args = parser.parse_args()
    package = args.package.resolve(strict=True)
    with (package / 'window.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        deadline = time.monotonic() + args.seconds
        db = sqlite3.connect(args.database.resolve(strict=True).as_uri()+'?mode=ro', uri=True, timeout=2)
        last = None
        while time.monotonic() < deadline:
            if not unused((package / 'rollout.log').read_text()) or (package / 'at-stop-secretary.sqlite').exists():
                raise SystemExit('Not a clean wait timeout')
            busy = blockers(db)
            if last != busy:
                print('blockers', *busy, flush=True)
                last = busy
            if not busy:
                db.close()
                with (package / 'window.claimed').open('x') as claim:
                    claim.write(str(os.getpid()))
                subprocess.run(args.command, check=True)
                return
            time.sleep(2)
        raise SystemExit('No safe window before deadline')


if __name__ == '__main__':
    main()
