// A fake `agy` for integration and adapter tests: `agy models` prints the catalog,
// `agy acp` speaks Agent Client Protocol JSON-RPC over lines and logs setup/prompts to calls.log.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === 'models') {
  process.stdout.write('Fetching available models...\n');
  process.stdout.write('gemini-4-neon-high\tGemini 4 Neon (High)\n');
  process.stdout.write('gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)\n');
  process.stdout.write('gemini-pro-orchestrator\n');
  process.exit(0);
}

const send = (message: object) => process.stdout.write(JSON.stringify(message) + '\n');
const configOptions = () => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'gemini-4-hydrogen-medium', name: 'Hydrogen' }, { value: 'gemini-4-neon-high', name: 'Neon' }] },
  { id: 'thought_level', name: 'Effort', category: 'thought_level', type: 'select', currentValue: effort ?? 'medium', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
];
let model = 'gemini-4-hydrogen-medium';
let effort: string | null = null;
let pending: { id: number; sessionId: string } | null = null;

createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.id === undefined) {
    if (message.method === 'session/cancel' && pending) {
      const { id } = pending;
      pending = null;
      send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled', usage: {} } });
    }
    return;
  }
  const { id, method, params } = message;
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } }, agentInfo: { name: 'Antigravity ACP Server', version: '0.0.0' } } });
  if (method === 'session/new' || method === 'session/resume') {
    const sessionId = method === 'session/resume' ? params.sessionId : 'agy-session';
    appendFileSync('calls.log', JSON.stringify({
      setup: method === 'session/resume' ? 'resume' : 'new', sessionId,
      mcpServers: params.mcpServers, systemPrompt: params._meta?.antigravity?.systemPrompt?.append ?? null,
    }) + '\n');
    const delay = process.cwd().includes('slow-resume') ? 300 : 0;
    setTimeout(() => {
      send({ id, result: { sessionId, configOptions: configOptions() } });
      if (method === 'session/new') send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'Compact' }, { name: 'review', description: 'review changes' }] } } });
    }, delay);
    return;
  }
  if (method === 'session/set_config_option') {
    if (params.configId === 'model') model = params.value;
    if (params.configId === 'thought_level') effort = params.value;
    return send({ id, result: { configOptions: configOptions() } });
  }
  if (method === 'session/delete') {
    appendFileSync('calls.log', JSON.stringify({ delete: params.sessionId }) + '\n');
    return send({ id, result: {} });
  }
  if (method === 'session/close') {
    appendFileSync('calls.log', JSON.stringify({ close: params.sessionId }) + '\n');
    return send({ id, result: {} });
  }
  if (method === 'session/prompt') {
    const text: string = params.prompt[0].text;
    appendFileSync('calls.log', JSON.stringify({ text, session: params.sessionId, model, effort, images: (params.prompt ?? []).filter((part: any) => part.type === 'image').length }) + '\n');
    if (text.includes('CRASH')) { process.stderr.write('connection refused\n'); process.exit(1); }
    if (process.cwd().includes('no-auth')) return send({ id, error: { code: -32000, message: 'Authentication required' } });
    if (text.includes('HANG')) return;
    if (text === '/compact') {
      if (!process.cwd().includes('quiet-compact')) send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'compaction_update', status: 'completed' } } });
      return send({ id, result: { stopReason: 'end_turn', usage: {} } });
    }
    if (text.includes('LONG')) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'думаю' } } } });
      pending = { id, sessionId: params.sessionId };
      return;
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ANSWER ${text}` } } } });
    send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } } });
  }
}).on('close', () => process.exit(0));
