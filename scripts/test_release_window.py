import importlib
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

window = importlib.import_module('release-window')
timeout = 'waiting 2026-12-29\nidle window unavailable\n'


class Window(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.db = sqlite3.connect(self.root / 'db')
        self.addCleanup(self.db.close)
        for query in window.CHECKS.values():
            self.db.execute('CREATE TABLE '+query.split()[0]+'(status,duration_ms,interrupted,next_run,state,notified)')

    def test_scheduled_window(self):
        for delay, expected in [(None, ()), (-60, ('scheduled',)), (1190, ('scheduled',)), (1800, ())]:
            with self.subTest(delay=delay):
                self.db.execute('DELETE FROM schedules')
                self.db.execute('INSERT INTO schedules(next_run) VALUES ((unixepoch()+?)*1000)', (delay,))
                self.assertEqual(window.blockers(self.db), expected)

    def test_busy(self):
        self.assertFalse(window.blockers(self.db))
        for name, query in window.CHECKS.items():
            self.db.execute('INSERT INTO '+query.split()[0]+" VALUES('running',NULL,0,unixepoch()*1000,'waiting',0)")
            self.assertEqual(window.blockers(self.db), (name,))
            self.db.rollback()

    def test_only_wait(self):
        self.assertTrue(window.unused(timeout*2))
        for log in ('', 'waiting now', timeout+'stopped', 'failed\n'+timeout, 'verified\n'+timeout):
            self.assertFalse(window.unused(log))

    def test_once(self):
        (self.root/'rollout.log').write_text(timeout)
        output = self.root/'calls'
        cmd = [sys.executable, window.__file__, '--seconds','3',self.root/'db',self.root,'touch',output]
        subprocess.run(cmd, check=True)
        output.unlink()
        self.assertNotEqual(subprocess.run(cmd, capture_output=True).returncode, 0)
        self.assertFalse(output.exists())

if __name__ == "__main__":
    unittest.main()
