#!/usr/bin/python3
import hashlib
import json
import sys
import time
import urllib.request
from pathlib import Path


def emit(**data):
    print(json.dumps(data), flush=True)


def mcp(method, **params):
    config = dict(arg.split("=", 1) for arg in sys.argv if arg.startswith("mcp_servers.secretary."))
    url = json.loads(config["mcp_servers.secretary.url"])
    auth = json.loads(config["mcp_servers.secretary.http_headers.Authorization"])
    if method == "tools/list":
        # Compare turns inside the synthetic HOME without storing credentials.
        marker = home / "previous"
        digest = hashlib.sha256(auth.encode()).hexdigest()
        if marker.exists() and marker.read_text() == digest:
            raise RuntimeError("MCP token reused")
        marker.write_text(digest)
    payload = dict(jsonrpc="2.0", id=1, method=method, params=params)
    request = urllib.request.Request(url, json.dumps(payload).encode(),
                                     {"Authorization": auth, "Content-Type": "application/json"})
    result = json.load(urllib.request.urlopen(request, timeout=5))["result"]
    assert not result.get("isError"), result
    return result


home = Path.home()
for line in sys.stdin:
    req = json.loads(line)
    if "id" not in req:
        continue
    method = req["method"]
    if method in ("thread/start", "thread/resume"):
        experimental = "reply_to_user" in req["params"].get("developerInstructions", "")
        emit(id=req["id"], result=dict(thread=dict(id="synthetic")))
    elif method == "turn/start":
        text = req["params"]["input"][0]["text"]
        emit(id=req["id"], result=dict(turn=dict(id="turn")))
        with (home / "inputs").open("a") as log:
            print(json.dumps([experimental, text]), file=log)
        if (home / ".secretary/node.json").exists():
            while text == "busy" and (home / "busy").exists():
                time.sleep(0.02)
            answer = {"busy": "done", "ping": "pong", "private": "private-answer"}[text]
        else:
            tools = {t["name"] for t in mcp("tools/list")["tools"]}
            assert ("reply_to_user" in tools) == experimental
            answer = "NO_REPLY"
            if text == "delegate":
                response = mcp("tools/call", name="send", arguments=dict(id=42, message="ping"))
                result = json.loads(response["content"][0]["text"])
                assert result["id"] == 42 and result["status"] in ("running", "queued")
                (home / "status").write_text(result["status"])
                # Keep #1 busy while the Node reconnects with its report queued.
                while (home / "hold").exists():
                    time.sleep(0.02)
            else:
                (home / "returned").touch()
        item = dict(type="agentMessage", id="answer", phase="final_answer", text=answer)
        emit(method="item/completed", params=dict(item=item))
        emit(method="turn/completed", params=dict(turn=dict(id="turn", status="completed")))
    else:
        emit(id=req["id"], result=dict(data=[]))
