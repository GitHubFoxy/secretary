"""One disposable Chromium instance. Run only via check-browser.sh."""
import json
import secrets
import subprocess
import time
from pathlib import Path
from threading import Thread

from renderer import verify_renderer
from site_demo import DemoServer, ORIGIN


# Inspect control geometry only. Never return field values, page content or DOM dumps.
MANAGER = """(focus => {
  if (location.protocol !== 'chrome:' || location.host !== 'password-manager') return null;
  const nodes = [];
  function visit(root) {
    for (const el of root.querySelectorAll('*')) {
      nodes.push(el);
      if (el.shadowRoot) visit(el.shadowRoot);
    }
  }
  visit(document);
  const visible = el => el.getClientRects().length && el.checkVisibility();
  const dialog = nodes.some(el => el.matches('dialog[open],cr-dialog[open],[role=dialog]') && visible(el));
  const buttons = nodes.filter(el => el.matches('cr-button,button') && visible(el));
  function button(label) {
    const el = buttons.find(b => [label, label + ' password'].includes(b.textContent.trim()));
    if (!el || el.disabled || el.hasAttribute('disabled')) return null;
    const r = el.getBoundingClientRect();
    return [r.x+r.width/2, r.y+r.height/2];
  }
  function insideDialog(el) {
    for (; el; el = el.parentElement || el.getRootNode().host)
      if (el.matches('dialog,cr-dialog,[role=dialog],add-password-dialog')) return true;
    return false;
  }
  const fields = nodes.filter(el => el.matches('input:not([type=hidden])') && visible(el) && insideDialog(el));
  const passwordLast = fields.length === 3 && fields[2].type === 'password';
  let focused = false;
  if (focus >= 0 && passwordLast && dialog) {
    fields[focus].focus();
    focused = fields[focus].matches(':focus');
  }
  return {dialog, add:button('Add'), save:button('Save'), fields:fields.length, passwordLast, focused};
})"""

FORM = """(() => {
  if (location.origin !== 'http://login.localhost:8765') return null;
  const button = document.querySelector('button');
  if (!button || !button.getClientRects().length) return false;
  const r = button.getBoundingClientRect();
  return [r.x+r.width/2, r.y+r.height/2];
})()"""


class Browser:
    def __init__(self, process):
        self.process = process
        self.sequence = 0
        self.session = None
        targets = self.call("Target.getTargets")["targetInfos"]
        page = next(t for t in targets if t["type"] == "page")
        self.target = page["targetId"]
        self.session = self.call("Target.attachToTarget", targetId=self.target, flatten=True)["sessionId"]

    def call(self, method, **params):
        self.sequence += 1
        command = dict(id=self.sequence, method=method, params=params)
        if self.session:
            command["sessionId"] = self.session
        self.process.stdin.write(json.dumps(command).encode() + b"\0")
        self.process.stdin.flush()
        while True:
            data = bytearray()
            while (chunk := self.process.stdout.read(1)) != b"\0":
                if not chunk:
                    raise RuntimeError("Chromium pipe closed")
                data.extend(chunk)
            response = json.loads(data)
            if response.get("id") == self.sequence:
                if "error" in response:
                    raise RuntimeError(method)
                return response["result"]

    def evaluate(self, expression):
        result = self.call("Runtime.evaluate", expression=expression, returnByValue=True)
        if "exceptionDetails" in result:
            raise RuntimeError("UI state unavailable")
        return result["result"]["value"]

    def click(self, point):
        for kind in ("mousePressed", "mouseReleased"):
            self.call("Input.dispatchMouseEvent", type=kind, x=point[0], y=point[1],
                      button="left", clickCount=1)

    def visit(self, url, title):
        self.call("Page.navigate", url=url)
        self.wait_title(title)

    def wait_title(self, title):
        wait(title, lambda: self.call("Target.getTargetInfo", targetId=self.target)["targetInfo"]["title"] == title)
        print(title, flush=True)

    def manager(self, stage, ready, focus=-1):
        previous = None

        def observe():
            nonlocal previous
            state = self.evaluate(f"{MANAGER}({focus})")
            if not state:
                return None
            summary = dict(state, add=bool(state["add"]), save=bool(state["save"]))
            if summary != previous:
                print(stage, summary, flush=True)
                previous = summary
            return state if ready(state) else None

        return wait(stage, observe)


def wait(stage, observe):
    for _ in range(60):
        if result := observe():
            return result
        time.sleep(0.1)
    raise RuntimeError("UI condition not met: " + stage)


def exercise(browser, password):
    browser.visit("chrome://password-manager/passwords", "Password Manager")
    before = browser.manager("before add", lambda s: s["add"] and not s["dialog"])
    time.sleep(0.5)
    browser.click(before["add"])
    browser.manager("after add", lambda s: s["dialog"] and s["passwordLast"])
    for index, value in enumerate((ORIGIN + "/", "synthetic", password)):
        browser.manager("focus " + str(index), lambda s: s["focused"], index)
        subprocess.run(["xdotool", "type", "--delay", "30", "--file", "-"],
                       input=value.encode(), check=True)
    ready = browser.manager("before save", lambda s: s["dialog"] and s["save"])
    time.sleep(0.3)
    browser.click(ready["save"])
    browser.manager("after save", lambda s: not s["dialog"] and s["add"] and not s["fields"])
    time.sleep(1)
    browser.visit("http://other.localhost:8765/", "Connect 403")
    for expected in (201, 401):
        browser.visit(ORIGIN + "/", "Connect 200")
        verify_renderer()
        time.sleep(1)
        browser.click([50, 180])
        time.sleep(1)
        if not browser.evaluate(FORM):
            print("Waiting for native suggestion", flush=True)
            subprocess.run(["xdotool", "key", "--delay", "500", "Tab", "Down", "Return"], check=True)
        point = wait("autofill button visible", lambda: browser.evaluate(FORM))
        print("Autofill button visible", flush=True)
        browser.click(point)
        browser.wait_title("Connect " + str(expected))
        verify_renderer()


def main():
    if Path.cwd() != Path("/site") or Path.home() != Path("/tmp") or Path("/sys/class/net").exists():
        raise SystemExit("Run only inside check-browser.sh")
    Path("/tmp/test").mkdir(mode=0o700)
    password = secrets.token_hex(24)
    with DemoServer(8765, password) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        # Chromium expects its private DevTools pipe on descriptors 3 and 4. No TCP listener.
        with subprocess.Popen([
            "bash", "-c", 'exec "$@" 3<&0 4>&1 </dev/null >/dev/null', "fixture",
            "/usr/lib/chromium/chromium", "--remote-debugging-pipe",
            "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run",
            "--no-default-browser-check", "--disable-background-networking", "--disable-sync",
            "--password-store=basic", "--user-data-dir=/tmp/test", "--window-size=1200,850",
            "--window-position=0,0", "about:blank",
        ], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
            try:
                window = subprocess.check_output(["xdotool", "search", "--sync", "--onlyvisible",
                                                  "--limit", "1", "--class", "chromium"], timeout=15)
                subprocess.run(["xdotool", "windowfocus", window.strip()], check=True)
                exercise(Browser(process), password)
            finally:
                process.terminate()
                server.shutdown()


if __name__ == "__main__":
    main()
