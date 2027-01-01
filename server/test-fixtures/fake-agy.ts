// A fake `agy` for integration and adapter tests: `agy models` prints the catalog,
// `agy acp` speaks Agent Client Protocol JSON-RPC over lines and logs setup/prompts to calls.log.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { appendFileSync, readFileSync } from 'node:fs';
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
let pending: { id: number; sessionId: string; text?: string } | null = null;
let permission: { id: number; promptId: number; cancelled?: boolean } | null = null;
let permissionSeq = 0;
const askPermission = (sessionId: string, promptId: number, cancelled = false) => {
  const id = 100 + permissionSeq++;
  permission = { id, promptId, cancelled };
  send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId, options: [{ kind: 'allow_once', optionId: 'allow' }, { kind: 'allow_always', optionId: 'always' }] } });
};

createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.id === undefined) {
    if (message.method === 'session/cancel' && pending) {
      const p = pending;
      pending = null;
      if (p.text?.includes('PERM_HANG')) return askPermission(p.sessionId, p.id, true);
      send({ jsonrpc: '2.0', id: p.id, result: { stopReason: 'cancelled', usage: {} } });
    }
    return;
  }
  if (message.method === undefined) {
    if (permission && message.id === permission.id) {
      appendFileSync('calls.log', JSON.stringify({ permission: message.result?.outcome ?? null }) + '\n');
      const p = permission;
      permission = null;
      send({ jsonrpc: '2.0', id: p.promptId, result: { stopReason: p.cancelled ? 'cancelled' : 'end_turn', usage: {} } });
    }
    return;
  }
  const { id, method, params } = message;
  if (method === 'initialize') {
    const result = { protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } }, agentInfo: { name: 'Antigravity ACP Server', version: process.env.FAKE_AGY_VERSION ?? '1.5.32' } };
    if (process.cwd().includes('slow-init')) {
      appendFileSync('initialize.log', 'initialize\n');
      setTimeout(() => send({ id, result }), 150);
      return;
    }
    return send({ id, result });
  }
  if (method === 'session/new' || method === 'session/resume') {
    const sessionId = method === 'session/resume' ? params.sessionId : 'agy-session';
    const dir = args.indexOf('--gemini-dir');
    const config = dir < 0 ? null : join(homedir(), args[dir + 1], 'config/hooks.json');
    const matcher = config && JSON.parse(readFileSync(config, 'utf8'))['secretary-delegation']?.PreToolUse[0].matcher;
    appendFileSync('calls.log', JSON.stringify({
      matcher,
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
    appendFileSync('calls.log', JSON.stringify({ config: params.configId, value: params.value }) + '\n');
    if (params.configId === 'model') model = params.value;
    if (params.configId === 'thought_level') effort = params.value;
    const reply = () => send({ id, result: { configOptions: configOptions() } });
    if (process.cwd().includes('slow-config') && params.configId === 'model') return setTimeout(reply, 150);
    return reply();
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
    if (text.includes('PERM_HANG')) { pending = { id, sessionId: params.sessionId, text }; return; }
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
    if (text.includes('PERM')) { askPermission(params.sessionId, id); return; }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ANSWER ${text}` } } } });
    send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } } });
  }
}).on('close', () => process.exit(0));
