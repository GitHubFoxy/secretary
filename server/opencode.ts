import { goKey } from './opencode-limits';
import { createHash } from 'node:crypto';
import { withAgyHooks } from './agy-hooks';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareMcp } from './external-mcp';
import { slashCommands } from './commands';
import { onAbort, spawnHarness, type Steer, type Turn, type TurnOptions } from './harness';
import type { Image } from './images';
import { visiblePreview } from './chat';
import { jsonRpc } from './json-rpc';

export type McpServer = { name: string } & (
  | { type: 'http'; url: string; headers: { name: string; value: string }[] }
  | { command: string; args: string[]; env: { name: string; value: string }[] }
);

type Prepared = Awaited<ReturnType<typeof prepareMcp>>;
type Launch = { args: string[]; env: NodeJS.ProcessEnv; prepared: Prepared };

export function acpServers(options: Pick<TurnOptions, 'mcpUrl' | 'mcpToken'>, prepared: Prepared): McpServer[] {
  const servers: McpServer[] = [];
  if (options.mcpUrl) servers.push({ type: 'http', name: 'secretary', url: options.mcpUrl, headers: [{ name: 'Authorization', value: `Bearer ${options.mcpToken}` }] });
  for (const { server, mapped } of prepared.servers) {
    const values = Object.entries(mapped).map(([name, key]) => ({ name, value: prepared.env[key] ?? '' }));
    if (server.type === 'stdio') servers.push({ name: server.name, command: server.command, args: server.args, env: values });
    else servers.push({ type: 'http', name: server.name, url: server.url, headers: values });
  }
  return servers;
}

type AcpSpec = {
  name: string;
  launch: (options: Pick<TurnOptions, 'systemPrompt' | 'mcpRoot' | 'mcpRole'>) => Promise<Launch>;
  capabilities: Record<string, unknown>;
  sessionMeta?: (options: TurnOptions) => Record<string, unknown>;
  reasoningConfigId: string;
  resultType: string;
  preparePrompt?: (text: string, options: TurnOptions) => Promise<string>;
  checkAgentInfo?: (info: any) => void;
  onMessage?: (message: any, harness: { write(message: object): void }) => void;
  authError?: (message: string) => string | null;
};

// ACP returns only a stop reason. For Owner fallback, keep one complete message
// after the last tool or thought. Mixed IDs or a resumed older message are ambiguous.
function finalMessage() {
  const seen = new Set<string>();
  let current: string | undefined;
  let text: string | null = '';
  return (update: any) => {
    switch (update?.sessionUpdate) {
      case 'tool_call':
      case 'tool_call_update':
      case 'agent_thought_chunk':
        current = undefined;
        text = '';
        break;
      case 'agent_message_chunk': {
        const { messageId, content } = update;
        if (text === null) break;
        if (content?.type !== 'text' || typeof content.text !== 'string' ||
            (messageId !== undefined && (typeof messageId !== 'string' || !messageId.trim()))) {
          text = null;
          break;
        }
        if (messageId !== current) {
          if (!messageId || seen.has(messageId) || (!current && text)) {
            text = null;
            break;
          }
          seen.add(messageId);
          current = messageId;
          text = '';
        }
        text += content.text;
        break;
      }
    }
    return text ?? '';
  };
}

export async function acpTurn(spec: AcpSpec, options: TurnOptions, text: string, images: Image[]): Promise<boolean> {
  const aborted = () => options.interrupt.aborted || options.stop.aborted;
  if (aborted()) return false;
  const { args, env, prepared } = await spec.launch(options);
  if (aborted()) return false;
  const servers = acpServers(options, prepared);
  const harness = spawnHarness(args, options.folder, options, env);
  const final = options.secretary && !options.compact && options.experimentalMode
    ? finalMessage() : null;
  let dispatched = false, accepted = false, answer = '', sessionId = '';
  let steer: Steer | undefined;
  let prompting = false, previewLength = 0;
  const { request, done } = jsonRpc(harness.child.stdout, message => harness.write(message), {
    errorMessage: error => JSON.stringify(error),
    onEof: async () => { await harness.close(); return harness.failure(spec.name); },
    onMessage: message => {
      spec.onMessage?.(message, harness);
      if (message.method === 'session/update') {
        // Resume can replay old updates before the current prompt.
        if (!prompting || message.params?.sessionId !== sessionId) return;
        if (!accepted) {
          accepted = true;
          options.onAccepted();
          if (steer && !aborted()) options.onSteer?.(steer);
        }
        const update = message.params.update;
        const chunk = update?.sessionUpdate === 'agent_message_chunk' ? update.content?.text : null;
        if (final) answer = final(update);
        else if (typeof chunk === 'string' && chunk) {
          answer += chunk;
          // Each preview replaces the previous snapshot. Geometric growth bounds
          // their combined length to 33 times the answer, even for one-byte chunks.
          if (answer.length >= previewLength * (33 / 32) && !options.compact && !aborted()
              && visiblePreview(answer)) {
            previewLength = answer.length;
            options.onPreview?.(answer);
          }
        }
      }
      if (message.method) options.onEvent(message);
    },
  });
  try {
    const initialized = await request('initialize', { protocolVersion: 1, clientCapabilities: spec.capabilities });
    if (aborted()) return false;
    if (servers.length) spec.checkAgentInfo?.(initialized?.agentInfo);
    const meta = spec.sessionMeta?.(options) ?? {};
    const session = options.resumeId
      ? await request('session/resume', { sessionId: options.resumeId, cwd: options.folder, mcpServers: servers, ...meta })
      : await request('session/new', { cwd: options.folder, mcpServers: servers, ...meta });
    sessionId = options.resumeId ?? session.sessionId;
    let observed: string | undefined, effort: string | undefined;
    async function configure(configId:string, value:string) {
      const result = await request('session/set_config_option', {sessionId,configId,value});
      for (const option of result?.configOptions ?? []) {
        if (option.id === 'model') observed = option.currentValue;
        if (option.id === spec.reasoningConfigId) effort = option.currentValue;
      }
    }
    if (aborted()) return false;
    if (options.model && options.model !== 'default') await configure('model',options.model);
    if (aborted()) return false;
    if (options.reasoning !== null) await configure(spec.reasoningConfigId,options.reasoning);
    if (observed && options.model && options.model !== 'default' && observed !== options.model) throw Error('ACP подтвердил другую модель');
    if (effort && options.reasoning !== null && effort !== options.reasoning) throw Error('ACP подтвердил другой reasoning');
    if (observed) options.onModel?.(observed,effort);
    options.onSessionId(sessionId);
    if (aborted()) return false;
    if (spec.name === 'OpenCode' && initialized?._meta?.steering?.supported === true && !options.compact) {
      steer = async (text, onDispatching) => {
        if (!prompting || aborted()) return 'rejected';
        const params = { sessionId, prompt: [{ type: 'text', text }] };
        onDispatching();
        const result = await request('_session/steering', params);
        if (result?.outcome === 'injected') return 'accepted';
        if (result?.outcome === 'promptRequired' && result.reason === 'noRunningTurn') return 'rejected';
        throw new Error('OpenCode не подтвердил доставку сообщения в текущий ход');
      };
    }
    const prompt = async (promptText: string, blocks: any[]) => {
      if (options.verifySubscription) {
        await options.verifySubscription();
        if (aborted()) return false;
      }
      dispatched = true;
      options.onDispatching();
      onAbort(options.interrupt, () => harness.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }));
      prompting = true;
      try {
        const result = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: promptText }, ...blocks] });
        if (!accepted) { accepted = true; options.onAccepted(); }
        const completed = result.stopReason === 'end_turn';
        options.onEvent({ type: spec.resultType, text: final && !completed ? '' : answer, stopReason: result.stopReason, usage: result.usage });
        return completed;
      } finally {
        prompting = false;
        if (steer) options.onSteer?.(null);
        if (previewLength) options.onPreview?.(null);
      }
    };
    if (options.compact) return await prompt('/compact', []);
    const promptText = spec.preparePrompt ? await spec.preparePrompt(text, options) : text;
    if (aborted()) return false;
    return await prompt(promptText, images.map(image => ({ type: 'image', data: image.data, mimeType: image.type })));
  } catch (error) {
    if (aborted() && !dispatched) return false;
    const message = error instanceof Error ? error.message : String(error);
    const authError = spec.authError?.(message);
    if (authError) throw new Error(authError);
    throw error;
  } finally {
    await harness.close();
    await done;
  }
}

// OPENCODE_CONFIG_CONTENT merges over the owner's file config: the adapter forces allow-all permissions
// (agents run without confirmations, like Claude with --dangerously-skip-permissions) and passes the
// Secretary system prompt as an instructions file, because systemPrompt must not touch the project's
// folder. Owner keys already in the variable survive.
export async function opencodeLaunch(options: Pick<TurnOptions, 'subscriptionAccount' | 'systemPrompt' | 'mcpRoot' | 'mcpRole'>) {
  const args = ['opencode', 'acp'];
  const prepared = await prepareMcp(options.mcpRoot, options.mcpRole);
  const env = prepared.env;
  let base: Record<string, unknown> = {};
  try { base = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? 'null') ?? {}; } catch {}
  if (!base || typeof base !== 'object') base = {};
  if (options.subscriptionAccount) {
    const apiKey = await goKey(options.subscriptionAccount);
    base = {enabled_providers:['opencode-go'], provider:{'opencode-go':{ options:{apiKey} }}};
  }
  let instructions = Array.isArray(base.instructions) ? base.instructions.filter((v: unknown): v is string => typeof v === 'string') : [];
  if (options.systemPrompt) {
    const file = join(tmpdir(), `secretary-opencode-${createHash('sha256').update(options.systemPrompt).digest('hex').slice(0, 16)}.md`);
    if (await Bun.file(file).text().catch(() => null) !== options.systemPrompt) await Bun.write(file, options.systemPrompt);
    if (!instructions.includes(file)) instructions = [...instructions, file];
  }
  // Нативный веб-поиск отключён: ищут только через наш MCP (Parallel). Последнее правило побеждает.
  const permissions = [
    { action: '*', resource: '*', effect: 'allow' },
    { action: 'websearch', resource: '*', effect: 'deny' },
    { action: 'subagent', resource: '*', effect: 'deny' },
  ];
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...base, permissions, ...(instructions.length ? { instructions } : {}) });
  return { args, env, prepared };
}

export function opencodeServers(options: Pick<TurnOptions, 'mcpUrl' | 'mcpToken'>, prepared: Prepared): McpServer[] {
  return acpServers(options, prepared);
}

export const opencodeTurn: Turn = (options, text, images) => acpTurn({
  name: 'OpenCode',
  launch: opencodeLaunch,
  capabilities: { session: { compaction: true } },
  reasoningConfigId: 'effort',
  resultType: 'opencode_result',
  preparePrompt: async (text, options) => {
    const match = text.match(/^\/([^\s]+)(?=\s|$)/);
    const skills = match && options.allowCodexSkills ? (await slashCommands('opencode', options.folder, true)).filter(skill => skill.name === match[1] && skill.path) : [];
    const skill = skills.length === 1 ? skills[0] : undefined;
    return skill ? `${text}\n\nПрочитай и выполни инструкции skill: ${skill.path}` : text;
  },
  authError: message => /auth_required/i.test(message) ? 'OpenCode требует входа. На Host выполните: opencode auth login' : null,
}, options, text, images);

export async function agyLaunch(options: Pick<TurnOptions, 'systemPrompt' | 'mcpRoot' | 'mcpRole'>) {
  const args = ['agy', 'acp', '--dangerously-skip-permissions'];
  const prepared = await prepareMcp(options.mcpRoot, options.mcpRole);
  return { args, env: prepared.env, prepared };
}

export function agyServers(options: Pick<TurnOptions, 'mcpUrl' | 'mcpToken'>, prepared: Prepared): McpServer[] {
  return acpServers(options, prepared);
}

function versionAtLeast(version: unknown, min: [number, number, number]): boolean {
  if (typeof version !== 'string') return false;
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return false;
  const parts = match.slice(1).map(Number);
  for (let i = 0; i < min.length; i++) {
    if (parts[i] !== min[i]) return parts[i] > min[i];
  }
  return true;
}

export const agyTurn: Turn = (options, text, images) => withAgyHooks(homedir(), dir => acpTurn({
  name: 'Antigravity CLI',
  launch: async options => {
    const launch = await agyLaunch(options);
    launch.args.push('--gemini-dir', dir);
    return launch;
  },
  capabilities: {},
  checkAgentInfo: info => {
    if (!versionAtLeast(info?.version, [1, 5, 31]))
      throw new Error(`AGY ${info?.version ?? 'неизвестной версии'} сохраняет секреты MCP: обновите AGY до версии 1.5.31 или новее`);
  },
  // Сохраняем подсказку на случай сбоя hook (AGY продолжает выполнение).
  sessionMeta: options => {
    const rule = 'Не запускай нативных субагентов. Делегируй только через MCP Secretary (send), если он доступен. Иначе выполняй задачу самостоятельно.';
    const append = [options.systemPrompt, rule].filter(Boolean).join('\n\n');
    return { _meta: { antigravity: { systemPrompt: { append } } } };
  },
  reasoningConfigId: 'thought_level',
  resultType: 'agy_result',
  onMessage: (message, harness) => {
    if (message.method === 'session/request_permission' && message.id !== undefined) {
      harness.write({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'cancelled' } } });
    }
  },
  authError: message => /auth(?:entication)? required|auth_required|please sign in|not logged in/i.test(message)
    ? 'Antigravity CLI требует входа. На Host выполните: agy login'
    : null,
}, options, text, images));
