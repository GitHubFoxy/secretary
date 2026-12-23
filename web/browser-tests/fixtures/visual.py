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
        with (Path.home() / "received").open("a") as log:
            print(text, file=log)
        if 'маршрут' in text:
            message("commentary", "Считаю расстояние…")
            call("html_render", title="Дистанция прогулки",html="""<style>
.sky{overflow:hidden;border-radius:26px;background:linear-gradient(#102040,#384075)}body{background:#f4f3ea;color:#133a30;padding:20px}p{margin:0}b{font: bold 34px Georgia}input{width:100%}button{margin-top:12px;width:100%}
</style><section class="sky"><p>Пешком · набережная</p><b>3 км</b>
<svg viewBox="0 0 300 90"><path d="M5 80 Q80 0 150 60 T295 15" fill="none" stroke="#abd3b3" stroke-width="10"/><circle cx="90" cy="40" r="11" fill="#087860"/></svg>
<input type="range" min="1" max="10" value="3"><button>Выбрать</button><small></small><nav><time>22:00</time></nav></section>
<script>
const input=document.querySelector('input');
const output=document.querySelector('b');
input.addEventListener('input',()=>{
  output.textContent=input.value+' км';
  document.querySelector('circle').setAttribute('cx',input.value*28);
});
document.querySelector('button').addEventListener('click',()=>secretary.answer('Пройду '+output.textContent));
document.querySelector('small').textContent=[typeof fetch,typeof parent,typeof WebSocket,typeof localStorage,typeof document.cookie,typeof postMessage,typeof Capacitor].every(t=>t==='undefined')?'Автономно':'Ошибка';
</script><img src="/blocked-img"><iframe src="/blocked-frame"></iframe><script src="/blocked-script"></script>""")
            emit(method="item/started", params=dict(threadId="synthetic",turnId="turn",item=dict(type="agentMessage",id="final_answer",phase="final_answer",text="")))
            for part in ["Выберите расстояние", " на шкале."]:
                emit(method="item/agentMessage/delta", params=dict(threadId="synthetic",turnId="turn",itemId="final_answer",delta=part))
                time.sleep(.25)
            message("final_answer", "Выберите расстояние на шкале.")
        else:
            message("final_answer", "Принял ответ.")
        emit(method="turn/completed", params=dict(turn=dict(id="turn", status="completed")))
    else:
        emit(id=req["id"], result=dict(data=[]))
