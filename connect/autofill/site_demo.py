"""Локальная демонстрация. Не использовать для защиты данных."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = "login.localhost:8765"
ORIGIN = "http://" + HOST
FORM = """
<h1>Вход в тестовый профиль</h1>
<p>Выберите сохранённую запись в браузере.</p>
<form action="/enter" method="post">
<label>Пользователь<input id="account" autocomplete="username" required></label>
<label>Пароль<input id="pass" type="password" autocomplete="current-password" required></label>
<button>Войти</button>
<small>Ожидается автозаполнение браузера</small><aside></aside>
</form>"""
STYLE = """
body{margin:12vh auto;width:min(480px,88%);background:#eff4fb;color:#14294a;font:18px system-ui}
main{padding:32px;background:white;border-radius:22px;border:1px solid #d5deeb}
h1{font-size:26px} b{color:#236553} input,button{box-sizing:border-box;width:100%;padding:12px;
font:inherit;margin:6px 0 16px;border:1px solid #ccd7e5;border-radius:10px}
aside{position:fixed;left:16px;bottom:16px;padding:12px;background:white}
aside::after{content:"Ожидание"}
form:has(#account:autofill):has(#pass:autofill) aside::after{content:"Автозаполнение";color:green}
button{color:white;background:#2256be;display:none}
form:has(#account:autofill):has(#pass:autofill) button{display:block}
form:has(#account:autofill):has(#pass:autofill) small{display:none}
"""


class Site(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def page(self, code, body):
        html = (f'<!doctype html><html lang="ru"><meta charset="utf-8"><title>Connect {code}</title>'
                f'<style>{STYLE}</style><main><b>Secretary Connect · демо</b>{body}</main></html>').encode()
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(html)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(html)

    def allowed(self):
        return self.headers.get_all("Host") == [HOST]

    def deny(self):
        self.page(403, "<h1>Вход заблокирован</h1><p>Проверьте адрес и источник запроса.</p>")

    def do_GET(self):
        if not self.allowed():
            return self.deny()
        if self.path != "/":
            return self.page(404, "")
        self.page(200, FORM)

    def do_POST(self):
        if (not self.allowed() or self.path != "/enter" or
                self.headers.get_all("Origin") != [ORIGIN] or
                self.headers.get_all("Content-Length") != ["0"] or "Transfer-Encoding" in self.headers):
            return self.deny()
        self.page(201, "<h1>Тестовый вход выполнен</h1><p>Сайт получил пустую форму. Проверки пароля на сервере нет.</p>")


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 8765), Site).serve_forever()
