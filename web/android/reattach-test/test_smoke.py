import hashlib
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import smoke


class SmokeTest(unittest.TestCase):
    def test_digest_and_ci_fail_before_transport(self):
        with tempfile.TemporaryDirectory() as tmp:
            apk = Path(tmp) / 'fake.apk'
            apk.write_bytes(b'changed')
            for ci, digest, error in [
                ('1', hashlib.sha256(b'changed').hexdigest(), 'manual only'),
                ('', '0' * 64, 'SHA-256 mismatch'),
            ]:
                command = ['smoke.py', 'mac', str(apk), '--trusted-sha256', digest]
                with patch.object(sys, 'argv', command), patch.dict(os.environ, {'CI':ci}, clear=True), \
                     patch.object(subprocess, 'Popen') as launch:
                    with self.assertRaisesRegex(RuntimeError, error):
                        smoke.main()
                    launch.assert_not_called()

    def test_worker_rechecks_digest(self):
        with patch.object(sys, 'stdin') as stdin, patch.object(smoke, 'run_avd') as launch:
            stdin.buffer = io.BytesIO(b'corrupted')
            with self.assertRaisesRegex(RuntimeError, 'SHA-256 mismatch'):
                smoke.worker(Path('/unused'), '0' * 64)
            launch.assert_not_called()

    def test_failed_install_cleans_process_and_home(self):
        # Run in a separate interpreter so the worker owns its signal handlers.
        program = """
import smoke, os, sys
from pathlib import Path

def fail(root, sdk, report, stack):
    global temp, child
    temp = root
    child = stack.enter_context(smoke.process(['/bin/sleep', '30'], {}, root / 'log'))
    raise RuntimeError('failed install')

smoke.run_avd = fail
smoke.sample = lambda *a: None
try:
    smoke.worker(Path('/unused'), smoke.hashlib.sha256(b'test').hexdigest())
except RuntimeError as err:
    if str(err) != 'failed install' or temp.exists() or child.poll() is None:
        raise
else:
    sys.exit(1)
"""
        result = subprocess.run([sys.executable, '-B', '-c', program], input=b'test',
                                cwd=Path(__file__).parent, capture_output=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(b'"removed": true', result.stdout)


if __name__ == '__main__':
    unittest.main()
