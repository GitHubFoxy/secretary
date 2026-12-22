import { appendFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';

const out = (message: object) => console.log(JSON.stringify(message));
const sessionId = 'running';


async function execute(id: number | undefined) {
  await Bun.write('instructions', '');
  const command = Bun.spawn(['sh', '-c', 'while [ ! -f release ]; do sleep 0.02; done; cat instructions > executed']);
  if (id === undefined) out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } });
  else out({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', title: 'Bash' } } });
  if (await command.exited !== 0) process.exit(1);
  if (id === undefined) out({ type: 'result', is_error: false });
  else out({ id, result: { stopReason: 'end_turn' } });
}

createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, message } = JSON.parse(line);
  if (method === 'initialize') return out({ id, result: { _meta: { steering: { supported: !existsSync('legacy') } } } });
  if (method === 'session/new') return out({ id, result: { sessionId } });
  if (method === 'session/prompt' || message?.role === 'user') {
    appendFileSync('calls', 'prompt\n');
    void execute(id);
    return;
  }
  appendFileSync('calls', line + '\n');
  if (method !== '_session/steering' || params.sessionId !== sessionId || params.prompt[0].type !== 'text') process.exit(2);
  const text = params.prompt[0].text;
  if (text === 'late') return out({ id, result: { outcome: 'promptRequired', reason: 'noRunningTurn' } });
  appendFileSync('instructions', text + '\n');
  if (text === 'rpc-error') return out({ id, error: { code: -32603, message: 'internal error' } });
  if (text === 'lost') return;
  if (text === 'unknown') return out({ id, result: {} });
  out({ id, result: { outcome: 'injected' } });
});
