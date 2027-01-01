import { readJsonLines } from './harness';
import { isHarness, type Harness } from './harnesses';
import { jsonRpc } from './json-rpc';

export type SlashCommand = { name: string; description: string; path?: string; scope?: string; disabled?: boolean };

function listedCommands(items: any[]): SlashCommand[] {
  return items.filter(item => typeof item?.name === 'string' && item.name !== 'compact')
    .map(item => ({name:item.name, description:item.description || '',
      ...(['repo','user','plugin','admin','system'].includes(item.scope) ? {scope:item.scope} : {}),
      ...(item.enabled === false || item.disabled ? {disabled:true} : {})}));
}

export function parseClaudeCommands(message: any): SlashCommand[] {
  if (message.response?.subtype !== 'success' || !Array.isArray(message.response.response?.commands)) throw new Error('Claude Code не вернул список команд');
  return listedCommands(message.response.response.commands.map((item:any) => ({
    ...item, scope:item?.source==='project' ? 'repo' : item?.source,
  })));
}

export function parseCodexSkills(result: any, cwd?: string): SlashCommand[] {
  if (!Array.isArray(result?.data)) throw new Error('Codex не вернул список skills');
  const commands: SlashCommand[] = [];
  for (const group of result.data) {
    if (cwd && group.cwd !== cwd) continue;
    if (group.errors?.length) throw new Error(group.errors.map((error: any) => error.message).join(', '));
    for (const skill of group.skills || []) {
      if (skill.enabled !== true || skill.disabled || skill.name === 'compact' || typeof skill.name !== 'string' ||
          typeof skill.path !== 'string' || !skill.path) continue;
      const scope = skill.pluginId || skill.path.includes('/plugins/cache/') ? 'plugin' : skill.scope;
      commands.push({name:skill.name, description:skill.description || '', path:skill.path, ...(scope ? {scope} : {})});
    }
  }
  return commands;
}

function parseAcpCommands(update: any, harness: string): SlashCommand[] {
  if (!Array.isArray(update?.availableCommands)) throw new Error(`${harness} не вернул список команд`);
  return listedCommands(update.availableCommands);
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

function combine(native: SlashCommand[], extra: SlashCommand[]) {
  const names = new Set(native.map(command => command.name));
  return [...native.filter(command => !command.disabled), ...extra.filter(skill => !names.has(skill.name))];
}

async function load(harness: string, cwd: string, refresh: boolean, codex: boolean) {
  if (!isHarness(harness)) throw new Error('Неизвестный harness');
  const [native, extra] = await Promise.all([
    loadNative(harness, cwd, refresh),
    harness === 'opencode' && codex ? loadNative('codex', cwd, refresh).catch(() => null) : [],
  ]);
  return {commands:combine(native, extra ?? []), incomplete:extra === null};
}

async function loadNative(harness: Harness, cwd: string, refresh: boolean): Promise<SlashCommand[]> {
  if (harness === 'agy' || harness === 'opencode') return loadAcp(harness, cwd);
  const p = Bun.spawn(harness === 'claude' ? ['claude', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'] : ['codex', 'app-server'], {cwd, env:{...process.env}, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', signal: AbortSignal.timeout(15000)});
  const send = (message: object) => { p.stdin.write(JSON.stringify(message) + '\n'); p.stdin.flush(); };
  if (harness === 'claude') send({type:'control_request', request_id:'commands', request:{subtype:'initialize'}});
  else {
    send({id:1, method:'initialize', params:{clientInfo:{name:'secretary', version:'0.1'}, capabilities:null}});
    send({method:'initialized'});
    send({id:2, method:'skills/list', params:{cwds:[cwd], forceReload:refresh}});
  }
  let commands: SlashCommand[] | undefined;
  try {
    await readJsonLines(p.stdout, message => {
      if (harness === 'claude' && message.type === 'control_response' && message.response?.request_id === 'commands') commands = parseClaudeCommands(message);
      if (harness === 'codex' && message.id === 2) {
        if (message.error) throw new Error(message.error.message);
        commands = parseCodexSkills(message.result, cwd);
      }
      if (commands) return false;
    });
  } finally { p.kill(); }
  if (!commands) throw new Error(`${harness} не ответил на запрос команд`);
  return commands;
}

const cache = new Map<string, {expires: number; value: Promise<SlashCommand[]>}>();
export function slashCommands(harness: string, cwd: string, codex = false) {
  const key = JSON.stringify([harness, cwd, codex]);
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;
  const value = load(harness, cwd, false, codex).then(({commands}) => commands.map(({scope, ...command}) => command));
  cache.set(key, {expires: Date.now() + 30000, value});
  value.catch(() => { if (cache.get(key)?.value === value) cache.delete(key); });
  return value;
}

export async function refreshCommands(harness: string, cwd: string, codex: boolean) {
  try {
    return await load(harness, cwd, true, codex);
  } finally {
    // Drop stale paths even if the source became unavailable. OpenCode with
    // Codex enabled shares its skill source with Codex in the same folder.
    for (const allowed of [false, true]) cache.delete(JSON.stringify([harness, cwd, allowed]));
    if (harness === 'codex') cache.delete(JSON.stringify(['opencode', cwd, true]));
    if (harness === 'opencode' && codex) {
      for (const allowed of [false, true]) cache.delete(JSON.stringify(['codex', cwd, allowed]));
    }
  }
}
