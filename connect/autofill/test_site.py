import unittest
from http.client import HTTPConnection
from threading import Thread
from site_demo import ThreadingHTTPServer, Site, HOST, ORIGIN


class TestSite(unittest.TestCase):
    def setUp(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Site)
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
                           {"Host": host, "Origin": origin})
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
        self.assertNotIn("name=", page)
        self.assertNotIn("<script", page)
        self.assertIn('autocomplete="current-password"', page)
        self.assertEqual(self.visit(path="/enter", body=b"")[0], 201)
        self.assertEqual(self.visit(path="/enter", body=b"x")[0], 403)
        for origin in ("null", "https://login.localhost:8765", "http://login.localhost:8766", "http://other.test"):
            self.assertEqual(self.visit(path="/enter", origin=origin, body=b"")[0], 403)
