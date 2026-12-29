#!/usr/bin/python3
import sys, json, select, urllib.request
from pathlib import Path
home = Path.home()
first = json.loads(sys.stdin.readline())
if first.get('request_id') == 'models':
    print(json.dumps(dict(type='control_response', response=dict(request_id='models', subtype='success', response=dict(models=[dict(resolvedModel='opus')])))))
    sys.exit()
text = first['message']['content']
def event(**data):
    print(json.dumps(data), flush=True)
def record(kind):
    with (home/'trace').open('a') as f:
        print(kind, text, file=f)
def wait(stage):
    while (home/stage).exists():
        if select.select([sys.stdin], [], [], .01)[0]:
            line = sys.stdin.readline()
            if not line: sys.exit()
            if json.loads(line)['type'] == 'control_request':
                record('interrupt')
                event(type='result', is_error=True)
                sys.exit()
record('stdin')
wait('before')
event(type='system', subtype='init', session_id='synthetic')
wait('after')
answer = 'OK-' + text
if 'reply_to_user' in sys.argv[sys.argv.index('--append-system-prompt')+1]:
    config = json.loads(sys.argv[sys.argv.index('--mcp-config')+1])['mcpServers']['secretary']
    payload = dict(jsonrpc='2.0', id=1, method='tools/call', params=dict(name='reply_to_user', arguments=dict(text=answer)))
    request = urllib.request.Request(config['url'], json.dumps(payload).encode(), {**config['headers'], 'Content-Type':'application/json'})
    result = json.load(urllib.request.urlopen(request))['result']
    assert not result.get('isError'), result
    record('reply_to_user')
    wait('published')
    answer = 'NO_REPLY'
event(type='assistant', message=dict(role='assistant',content=[dict(type='text',text=answer)]))
record('result')
event(type='result',is_error=False,result=answer)
