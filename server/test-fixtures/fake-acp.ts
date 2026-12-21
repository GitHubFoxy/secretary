import { createInterface } from 'node:readline';

const send = (message: object) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
const update = (sessionId: string | undefined, update: object) =>
  send({ method: 'session/update', params: { sessionId, update } });
const stale = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'stale' } };

createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'session/resume') update(params.sessionId, stale);
  if (method === 'session/prompt') {
    for (const part of JSON.parse(params.prompt[0].text)) update(params.sessionId, part);
    update('other', stale);
    update(undefined, stale);
    send({ id, result: { stopReason: 'end_turn' } });
  } else send({ id, result: {} });
});
