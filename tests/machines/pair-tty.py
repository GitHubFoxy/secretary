"""Exercise the actual Node CLI through a disposable Unix terminal."""
import json
import os
import pty
import select
import subprocess
import tempfile
import termios
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

received = []


class Host(BaseHTTPRequestHandler):
    def do_POST(self):
        received.append(json.loads(self.rfile.read(int(self.headers['Content-Length']))))
        self.send_response(403)
        self.end_headers()


def check(keys, expected):
    master, slave = pty.openpty()
    try:
        initial = termios.tcgetattr(slave)
        with tempfile.TemporaryDirectory() as home:
            url = f'http://127.0.0.1:{host.server_port}'
            with subprocess.Popen(['bun', 'server/node-agent.ts', 'pair', url],
                                  env={'PATH': os.environ['PATH'], 'HOME': home},
                                  stdin=slave, stdout=slave, stderr=slave) as child:
                try:
                    output = b''
                    while 'Код сопряжения:'.encode() not in output:
                        assert select.select([master], [], [], 5)[0], 'missing prompt'
                        output += os.read(master, 4096)
                    assert not termios.tcgetattr(slave)[3] & termios.ECHO
                    os.write(master, b'123456' + keys)
                    assert child.wait(timeout=5) == 1
                    while select.select([master], [], [], 0)[0]:
                        output += os.read(master, 4096)
                    assert b'123456' not in output and b'123457' not in output
                    assert expected.encode() in output
                    assert termios.tcgetattr(slave) == initial, 'terminal settings not restored'
                finally:
                    if child.poll() is None:
                        child.kill()
    finally:
        os.close(slave)
        os.close(master)


with HTTPServer(('127.0.0.1', 0), Host) as host:
    threading.Thread(target=host.serve_forever, daemon=True).start()
    try:
        check(b'\x03', 'Нужен код сопряжения')
        check(b'\x04', 'Нужен код сопряжения')
        assert not received
        check(b'\x7f7\r', 'HTTP 403')
        assert received == [{'code': '123457'}]
    finally:
        host.shutdown()
