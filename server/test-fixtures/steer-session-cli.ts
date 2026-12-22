import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const mode = process.argv[2];
const sessionId = 'test-session';
const log = (step: string) => appendFileSync('steps', step + '\n');
const out = (event: object) => console.log(JSON.stringify(event));

async function prompt(text: string, id?: number) {
  log('prompt ' + text);
  if (text === 'долгая команда') {
    const command = Bun.spawn(['sh', '-c', 'while [ ! -f release ]; do sleep 0.02; done; echo completed >> steps']);
    if (id === undefined) {
      out({ type: 'assistant', session_id: sessionId, message: { content: [{ type: 'tool_use', name: 'Bash', id: 'tool' }] } });
    } else {
      out({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tool', title: 'Bash' } } });
    }
    if (await command.exited !== 0) process.exit(1);
  }
  if (id === undefined) out({ type: 'result', session_id: sessionId, result: 'готово', is_error: false });
  else out({ id, result: { stopReason: 'end_turn' } });
}

createInterface({ input: process.stdin }).on('line', line => {
  const { method, params, id, type, message } = JSON.parse(line);
  if (type === 'user') return void prompt(message.content);
  if (method === 'initialize') return out({ id, result: {
    agentInfo: { name: 'test', version: '1.6.1' },
    _meta: mode === 'unsupported' ? {} : { steering: { supported: true } },
  } });
  if (method === 'session/new') return out({ id, result: { sessionId } });
  if (method === 'session/resume' && params.sessionId === sessionId) return out({ id, result: {} });
  if (method === 'session/prompt' && params.sessionId === sessionId) return void prompt(params.prompt[0].text, id);
  if (method === '_session/steering' && params.sessionId === sessionId && mode !== 'unsupported') {
    log(mode + ' ' + params.prompt[0].text);
    const result = mode === 'rejected' ? { outcome: 'promptRequired', reason: 'noRunningTurn' } : { outcome: 'injected' };
    return out({ id, result });
  }
  log('unexpected ' + line);
  process.exit(1);
});
