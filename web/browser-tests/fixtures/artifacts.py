#!/usr/bin/python3
import json
import sys
import time
import urllib.request
from pathlib import Path


def emit(**data):
    print(json.dumps(data), flush=True)


def call(name, **arguments):
    config = dict(arg.split("=", 1) for arg in sys.argv if arg.startswith("mcp_servers.secretary."))
    url = json.loads(config["mcp_servers.secretary.url"])
    auth = json.loads(config["mcp_servers.secretary.http_headers.Authorization"])
    payload = dict(jsonrpc="2.0", id=1, method="tools/call", params=dict(name=name, arguments=arguments))
    request = urllib.request.Request(url, json.dumps(payload).encode(),
                                     {"Authorization": auth, "Content-Type": "application/json"})
    result = json.load(urllib.request.urlopen(request, timeout=5))["result"]
    assert not result.get("isError"), result
    return json.loads(result["content"][0]["text"])


def message(phase, text):
    item = dict(type="agentMessage", id=phase, phase=phase, text=text)
    emit(method="item/completed", params=dict(item=item))


for line in sys.stdin:
    req = json.loads(line)
    if "id" not in req:
        continue
    method = req["method"]
    if method in ("thread/start", "thread/resume"):
        experimental = "reply_to_user" in req["params"]["developerInstructions"]
        emit(id=req["id"], result=dict(thread=dict(id="synthetic")))
    elif method == "turn/start":
        emit(id=req["id"], result=dict(turn=dict(id="turn")))
        text = req["params"]["input"][0]["text"].strip()
        docs = call("preview_html", action="list")
        args = dict(action="create", title="Маршрут выходного дня", path=str(Path.home() / "weekend.html"))
        if docs:
            copy = call("preview_html", action="checkout", id=docs[0]["id"])
            args = dict(action="update", id=copy["id"], baseVersion=copy["version"], path=copy["path"])
        place = "Кофейня" if docs else "Ботанический сад"
        Path(args["path"]).write_text("""<!doctype html><html><head><style>
          body{margin:0;padding:7%;background:#faf7ed;color:#174e42;font:18px system-ui}
          h1{font: bold clamp(32px,6vw,65px) Georgia}section{padding:5%;border-radius:16px;background:#d7e8d9;margin-top:12px}
          </style></head><body><small>ВОСКРЕСЕНЬЕ · 12 МАЯ</small><h1>День у реки</h1>
          <section>10:00 · Прогулка по набережной</section><section>12:30 · """+place+"""</section>
          <script>parent.postMessage('ran','*')</script><img hidden src="/blocked-resource">
          <meta http-equiv="refresh" content="0;url=/blocked-nav"></body></html>""")
        call("preview_html", **args)
        message("final_answer", "Готово.")
        emit(method="turn/completed", params=dict(turn=dict(id="turn", status="completed")))
    else:
        emit(id=req["id"], result=dict(data=[]))
