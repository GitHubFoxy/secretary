import { readJsonLines } from './harness';
import { isHarness } from './harnesses';
import { jsonRpc } from './json-rpc';

export type SlashCommand = { name: string; description: string; path?: string };

export function parseClaudeCommands(message: any): SlashCommand[] {
  if (message.response?.subtype !== 'success' || !Array.isArray(message.response.response?.commands)) throw new Error('Claude Code не вернул список команд');
  return message.response.response.commands.filter((item: any) => typeof item.name === 'string' && item.name !== 'compact')
    .map((item: any) => ({name: item.name, description: item.description || ''}));
}

export function parseCodexSkills(result: any): SlashCommand[] {
  if (!Array.isArray(result?.data)) throw new Error('Codex не вернул список skills');
  const commands: SlashCommand[] = [];
  for (const group of result.data) {
    if (group.errors?.length) throw new Error(group.errors.map((error: any) => error.message).join(', '));
    for (const skill of group.skills || []) if (skill.enabled && skill.name !== 'compact' && skill.path) commands.push({name: skill.name, description: skill.description || '', path: skill.path});
  }
  return commands;
}

function parseAcpCommands(update: any, harness: string): SlashCommand[] {
  if (!Array.isArray(update?.availableCommands)) throw new Error(`${harness} не вернул список команд`);
  return update.availableCommands.filter((item: any) => typeof item.name === 'string' && item.name !== 'compact')
    .map((item: any) => ({ name: item.name, description: item.description || '' }));
}

export function parseOpencodeCommands(update: any): SlashCommand[] {
  return parseAcpCommands(update, 'OpenCode');
}

export function parseAgyCommands(update: any): SlashCommand[] {
  return parseAcpCommands(update, 'Antigravity CLI');
}

async function loadAcp(harness: 'opencode' | 'agy', cwd: string): Promise<SlashCommand[]> {
  const args = harness === 'agy' ? ['agy', 'acp', '--dangerously-skip-permissions'] : ['opencode', 'acp'];
  const parse = harness === 'agy' ? parseAgyCommands : parseOpencodeCommands;
  const p = Bun.spawn(args, { cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env: { ...process.env }, signal: AbortSignal.timeout(15000) });
  const send = (message: object) => { p.stdin.write(JSON.stringify(message) + '\n'); p.stdin.flush(); };
  let found!: (commands: SlashCommand[]) => void;
  const ready = new Promise<SlashCommand[]>(resolve => { found = resolve; });
  const { request, done } = jsonRpc(p.stdout, send, { onMessage: message => {
    if (message.method === 'session/update' && message.params?.update?.sessionUpdate === 'available_commands_update') found(parse(message.params.update));
  } });
  try {
    await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const session = await request('session/new', { cwd, mcpServers: [] });
    const commands = await Promise.race([ready, done.then(error => { throw error; })]);
    // The listing session is empty: close it so command lookups don't fill harness history.
    await request(harness === 'agy' ? 'session/close' : 'session/delete', { sessionId: session.sessionId });
    return commands;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (harness === 'agy' && /authentication required|auth_required|please sign in|not logged in/i.test(message))
      throw new Error('Antigravity CLI требует входа. На Host выполните: agy login');
    throw error;
  } finally { p.kill(); }
}

async function load(harness: string, cwd: string): Promise<SlashCommand[]> {
  if (!isHarness(harness)) throw new Error('Неизвестный harness');
  if (harness === 'opencode') {
    const [commands, skills] = await Promise.all([loadAcp('opencode', cwd), load('codex', cwd).catch(() => [])]);
    const names = new Set(commands.map(command => command.name));
    return [...commands, ...skills.filter(skill => !names.has(skill.name))];
  }
  if (harness === 'agy') return loadAcp('agy', cwd);
  const p = Bun.spawn(harness === 'claude' ? ['claude', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'] : ['codex', 'app-server'], {cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', signal: AbortSignal.timeout(15000)});
  const send = (message: object) => { p.stdin.write(JSON.stringify(message) + '\n'); p.stdin.flush(); };
  if (harness === 'claude') send({type:'control_request', request_id:'commands', request:{subtype:'initialize'}});
  else {
    send({id:1, method:'initialize', params:{clientInfo:{name:'secretary', version:'0.1'}, capabilities:null}});
    send({method:'initialized'});
    send({id:2, method:'skills/list', params:{cwds:[cwd]}});
  }
  let commands: SlashCommand[] | undefined;
  try {
    await readJsonLines(p.stdout, message => {
      if (harness === 'claude' && message.type === 'control_response' && message.response?.request_id === 'commands') commands = parseClaudeCommands(message);
      if (harness === 'codex' && message.id === 2) {
        if (message.error) throw new Error(message.error.message);
        commands = parseCodexSkills(message.result);
      }
      if (commands) return false;
    });
  } finally { p.kill(); }
  if (!commands) throw new Error(`${harness} не ответил на запрос команд`);
  return commands;
}

const cache = new Map<string, {expires: number; value: Promise<SlashCommand[]>}>();
export function slashCommands(harness: string, cwd: string) {
  const key = JSON.stringify([harness, cwd]);
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;
  const value = load(harness, cwd);
  cache.set(key, {expires: Date.now() + 30000, value});
  value.catch(() => { if (cache.get(key)?.value === value) cache.delete(key); });
  return value;
}
