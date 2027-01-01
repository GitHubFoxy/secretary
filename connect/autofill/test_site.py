import secrets
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from threading import Thread
from site_demo import DemoServer, HOST, ORIGIN


class TestSite(unittest.TestCase):
    def setUp(self):
        password = secrets.token_hex(24)
        self.valid = b"username=synthetic&password=" + password.encode()
        server = DemoServer(0, password)
        self.port = server.server_port
        worker = Thread(target=server.serve_forever, args=(0.02,))
        worker.start()
        self.addCleanup(server.server_close)
        self.addCleanup(worker.join)
        self.addCleanup(server.shutdown)

    def visit(self, host=HOST, path="/", origin=ORIGIN, body=None):
        client = HTTPConnection("127.0.0.1", self.port, timeout=2)
        try:
            client.request("GET" if body is None else "POST", path, body,
                           {"Host": host, "Origin": origin, "Content-Type": "application/x-www-form-urlencoded"})
            response = client.getresponse()
            return response.status, response.read().decode()
        finally:
            client.close()

    def test_domain(self):
        for other in ("127.0.0.1:8765", "login.localhost:8766", "localhost.evil.test:8765", "other.localhost:8765", "sub.login.localhost:8765"):
            status, page = self.visit(other)
            self.assertEqual(status, 403)
            self.assertNotIn("<input", page)
            self.assertEqual(self.visit(other, "/enter", body=b"")[0], 403)

    def test_form(self):
        status, page = self.visit()
        self.assertEqual(status, 200)
        self.assertIn('name="username"', page)
        self.assertIn('name="password"', page)
        self.assertNotIn("<script", page)
        self.assertIn('autocomplete="current-password"', page)
        for origin in ("null", "https://login.localhost:8765", "http://login.localhost:8766", "http://other.test"):
            self.assertEqual(self.visit(path="/enter", origin=origin, body=self.valid)[0], 403)

    def test_authentication(self):
        for body in (b"", b"username=&password=", b"username=synthetic&password=incorrect",
                     self.valid.replace(b"synthetic", b"other"), self.valid + b"&password="):
            self.assertEqual(self.visit(path="/enter", body=body)[0], 401)
        self.assertEqual(self.visit(path="/enter", body=self.valid)[0], 201)
        self.assertEqual(self.visit(path="/enter", body=self.valid)[0], 401)

    def test_concurrent_use(self):
        with ThreadPoolExecutor(2) as pool:
            attempts = [pool.submit(self.visit, path="/enter", body=self.valid) for _ in range(2)]
            self.assertEqual(sorted(a.result()[0] for a in attempts), [201, 401])
