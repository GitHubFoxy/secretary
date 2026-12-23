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
        answer = "NO_REPLY"
        if Path.cwd().name == "specialist":
            with (Path.home() / "received").open("a") as log:
                print(text, file=log)
            if text == "PRIVATE-TASK-fast1":
                while not (Path.home() / "release").exists():
                    time.sleep(0.02)
        elif not text.startswith("[report"):
            message("commentary", "Промежуточный комментарий")
            if text == "fast1":
                # Exercise fallback to the next turn on older CLIs.
                steer = json.loads(next(sys.stdin))
                assert steer["method"] == "turn/steer", steer
                emit(id=steer["id"], error=dict(code=-32601, message="Method not found"))
                while (Path.home() / "hold").exists():
                    time.sleep(0.02)
            if text != "normal":
                call("begin_delegation", text="Сейчас разберусь.")
                if text == "single":
                    (Path.home() / "ready").touch()
                    while not (Path.home() / "go").exists():
                        time.sleep(0.02)
                call("send", id=42, message="PRIVATE-TASK-" + text)
            if text == "fast3":
                (Path.home() / "release").touch()
            if text == "normal":
                if experimental:
                    call("reply_to_user", text="Обычный ответ")
                else:
                    answer = "Обычный ответ"
            with (Path.home() / "sent").open("a") as log:
                print(int(experimental), text, file=log)
        message("final_answer", answer)
        emit(method="turn/completed", params=dict(turn=dict(id="turn", status="completed")))
    else:
        emit(id=req["id"], result=dict(data=[]))
