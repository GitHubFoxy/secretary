import { vmCall, vmTool } from './vm-tool';
import { withoutImageEcho } from './images';
import { createHash } from 'node:crypto';
import { visiblePreview } from './chat';
import { prepareMcp } from './external-mcp';
import { slashCommands } from './commands';
import { harnessTiming, onAbort, readJsonLines, spawnHarness, type Turn } from './harness';
import { jsonRpc } from './json-rpc';
import type { ThreadStartParams } from './protocol/v2/ThreadStartParams';
import type { TurnStartParams } from './protocol/v2/TurnStartParams';

export async function codexThreadStart(options: Pick<import('./harness').TurnOptions, 'folder' | 'secretary' | 'systemPrompt' | 'model' | 'ephemeralFrames' | 'assignmentCheck'>): Promise<ThreadStartParams> {
  const agentsFile = Bun.file(`${options.folder}/AGENTS.md`);
  const preferences = options.secretary && !options.ephemeralFrames && await agentsFile.exists() ? await agentsFile.text() : undefined;
  const developerInstructions = [options.systemPrompt, preferences].filter(Boolean).join('\n\n') || undefined;
  const start: ThreadStartParams = { model: options.model, cwd: options.folder, approvalPolicy: 'never', sandbox: 'danger-full-access', developerInstructions };
  if (options.ephemeralFrames || options.assignmentCheck) {
    start.ephemeral = true;
    start.sandbox = 'read-only';
  }
  return start;
}

export async function codexLaunch(options: import('./harness').TurnOptions) {
  // Делегирование проходит через MCP Secretary с учётом прав роли.
  const args = [
    process.platform==='win32' ? Bun.which('codex',{PATH:process.env.PATH}) ?? 'codex' : 'codex', 'app-server',
    '-c', 'agents.enabled=false',
    '-c', 'features.multi_agent_v2=false',
    '-c', 'features.multi_agent=false', // Совместимость с CLI до agents.enabled.
  ];
  if (options.vmExec) args.push('-c','features.shell_tool=false','-c','features.unified_exec=false','-c','mcp_servers={}', '-c','features.memories=false');
  if (options.assignmentCheck) {
    if (options.resumeId || options.mcpRoot || options.mcpUrl) throw Error('Сверке нужен отдельный контекст без MCP');
    args.push('-c','mcp_servers={}','-c','features.memories=false','-c','history.persistence="none"');
  }
  if (options.ephemeralFrames) {
    if (options.resumeId) throw Error('Для снимков нужен временный контекст');
    // The single phone-gated tool is the only one exposed by this one-turn token.
    args.push('-c','mcp_servers.secretary.tools.android_action.approval_mode="approve"','-c','history.persistence="none"','-c','features.memories=false');
  }
  if (options.subscriptionAccount) args.push('-c','forced_login_method="chatgpt"', '-c','model_provider="openai"',
    '-c',`model_reasoning_effort=${JSON.stringify(options.reasoning)}`);
  args.push('-c', 'web_search="disabled"');
  if (options.mcpUrl) args.push('-c', `mcp_servers.secretary.url="${options.mcpUrl}"`, '-c', `mcp_servers.secretary.http_headers.Authorization="Bearer ${options.mcpToken}"`);
  const {env, servers} = await prepareMcp(options.mcpRoot, options.mcpRole);
  for (const {server, mapped} of servers) {
    // Имена — как есть, без кавычек: validate() пускает только [A-Za-z0-9_-],
    // всё это безопасно в dotted-ключах codex. JSON.stringify давал буквальные
    // кавычки в имени ('"parallel"'), и codex отвергал сервер:
    // Invalid MCP server name ... must match ^[a-zA-Z0-9_:@/.-]+$.
    const prefix = `mcp_servers.${server.name}`;
    if (server.type === 'stdio') {
      args.push('-c', `${prefix}.command=${JSON.stringify(process.execPath)}`, '-c', `${prefix}.args=${JSON.stringify([`${import.meta.dir}/mcp-exec.ts`, server.command, JSON.stringify(server.args), JSON.stringify(mapped)])}`, '-c', `${prefix}.env_vars=${JSON.stringify(Object.values(mapped))}`);
    } else {
      args.push('-c', `${prefix}.url=${JSON.stringify(server.url)}`);
      for (const [name, key] of Object.entries(mapped)) args.push('-c', `${prefix}.env_http_headers.${name}=${JSON.stringify(key)}`);
    }
  }
  return { args, env };
}

function imageInput(images: import('./images').Image[]) {
  return images.map(image => ({ type: 'image' as const, url: `data:${image.type};base64,${image.data}` }));
}

export const codexTurn: Turn = async (options, text, images) => {
  if (options.interrupt.aborted || options.stop.aborted) return false;
  const { args, env } = await codexLaunch(options);
  if (options.interrupt.aborted || options.stop.aborted) return false;
  const harness = spawnHarness(args, options.folder, options, env);
  let dispatched = false;
  let threadId: string;
  let turnId: string | undefined;
  type Completion = { method: string; params: { turn: { status: string } } };
  const earlyCompletions = new Map<string, Completion>();
  let preview: { id:string; text:string; published:number } | undefined;
  function clearPreview() {
    if (preview?.published) options.onPreview?.(null);
    preview = undefined;
  }
  let finished = false;
  let succeeded = false;
  let steering = false;
  let hasImages = images.length > 0;
  const pending = new Set<Promise<unknown>>();
  const lateReplies = new Set<Promise<unknown>>();
  function disableSteer() {
    if (!steering) return;
    steering = false;
    options.onSteer?.(null);
  }
  let finish!: (value: boolean) => void;
  const completed = new Promise<boolean>(resolve => { finish = resolve; });
  function complete(message: Completion) {
    finished = true;
    disableSteer();
    succeeded = message.params.turn.status === 'completed';
    finish(succeeded);
    options.onEvent(message);
  }
  const vmStop = new AbortController();
  const { request, done } = jsonRpc(harness.child.stdout, message => harness.write(message), {
    outputClosed: harness.outputClosed,
    errorMessage: error => JSON.stringify(error),
    onEof: async () => { await harness.close(); return harness.failure('Codex'); },
    onMessage: message => {
      if (!message.method) return;
      if (process.platform === 'win32' && message.method === 'item/completed' &&
          message.params?.item?.type === 'commandExecution' && message.params.item.status === 'declined')
        console.warn('Codex Windows: commandExecution declined');
      if (options.vmExec && message.method==='item/tool/call') {
        const signal=AbortSignal.any([options.stop,options.interrupt,vmStop.signal]);
        void vmCall(message.params, options.vmExec, signal).then(result=>harness.write({id:message.id,result}));
        return;
      }
      if (hasImages) {
        message=withoutImageEcho(message);
        if (!message) return;
      }
      if (message.method === 'turn/completed') {
        const { threadId: source, turn } = message.params;
        if (!dispatched || finished || (source != null && source !== threadId)) return;
        if (!options.compact && turnId === undefined) {
          // Only the turn/start reply identifies which early completion belongs to this request.
          if (turn.id && !earlyCompletions.has(turn.id)) earlyCompletions.set(turn.id, message);
          return;
        }
        if (options.compact || turn.id === turnId) complete(message);
        return;
      }
      const p = message.params;
      if (options.onPreview && !finished && turnId && p?.threadId === threadId && p.turnId === turnId &&
          !options.compact && !options.interrupt.aborted && !options.stop.aborted && !message.parent_tool_use_id) {
        if (message.method === 'item/started' && p.item?.type === 'agentMessage') {
          clearPreview();
          if (p.item.phase === 'final_answer' && typeof p.item.id === 'string' && p.item.id)
            preview = {id:p.item.id, text:'', published:0};
        } else if (message.method === 'item/agentMessage/delta' && preview && p.itemId === preview.id && typeof p.delta === 'string') {
          preview.text += p.delta;
          if (preview.text.length >= preview.published * (33 / 32) && visiblePreview(preview.text)) {
            preview.published = preview.text.length;
            options.onPreview(preview.text);
          }
        } else if (message.method === 'item/completed' && preview && p.item?.id === preview.id) {
          options.onEvent(message);
          clearPreview();
          return;
        }
      }
      options.onEvent(message);
    },
  });
  const result = Promise.race([completed, done.then(() => false)]);
  try {
    await request('initialize', { clientInfo: { name: 'secretary', version: '0.1.0' }, capabilities: options.vmExec ? {experimentalApi:true} : null });
    harness.write({ jsonrpc: '2.0', method: 'initialized' });
    const account = await request('account/read', { refreshToken: false });
    if (options.subscriptionAccount) checkSubscription(account.account, options.subscriptionAccount);
    if (account.requiresOpenaiAuth && !account.account) throw new Error('Codex не вошёл в подписку. На Host выполните: codex login --device-auth');
    const start = await codexThreadStart(options);
    if (options.vmExec) Object.assign(start,{sandbox:'read-only',dynamicTools:[vmTool]});
    const { developerInstructions } = start;
    const blocked = 'В истории Codex обнаружено служебное правило прежней версии. Запрос не отправлен. Для продолжения явно начните новый контекст.';
    if (options.legacyProcedureCheck === 'blocked') throw Error(blocked);
    const thread = options.resumeId
      ? await request('thread/resume', { threadId: options.resumeId, ...(options.vmExec?{sandbox:'read-only',approvalPolicy:'never'}:{}), model: options.model, excludeTurns: !options.legacyProcedureCheck, developerInstructions })
      : await request('thread/start', start);
    if (process.platform === 'win32') {
      const policy = thread.approvalPolicy;
      const sandbox = thread.sandbox?.type;
      console.info('Codex Windows', {
        thread: options.resumeId ? 'resume' : 'start',
        approval: ['never','on-request','untrusted','on-failure'].includes(policy) ? policy : policy?.granular ? 'granular' : 'unknown',
        sandbox: ['readOnly','workspaceWrite','dangerFullAccess','externalSandbox'].includes(sandbox) ? sandbox : 'unknown',
        vm: !!options.vmExec,
      });
    }
    if (options.vmExec && thread.sandbox?.type!=='readOnly') throw Error('Codex не подтвердил ограничения основной машины');
    if ((options.ephemeralFrames || options.assignmentCheck) && (thread.thread.ephemeral !== true || thread.thread.path !== null ||
        thread.sandbox?.type !== 'readOnly' || thread.sandbox.networkAccess !== false))
      throw Error(options.assignmentCheck ? 'Codex не подтвердил режим проверки' : 'Codex не подтвердил временный контекст для снимков');
    if (thread.model && options.model && thread.model !== options.model) throw Error('Codex подтвердил другую модель');
    if (options.subscriptionAccount && thread.modelProvider !== 'openai')
      throw Error('Провайдер Codex не подтверждён');
    if (thread.model) options.onModel?.(thread.model,options.subscriptionAccount ? thread.reasoningEffort : undefined);
    threadId = thread.thread.id;
    if (options.legacyProcedureCheck) {
      const turns = thread.thread.turns;
      if (threadId !== options.resumeId || !Array.isArray(turns))
        throw Error('Не удалось проверить прежний контекст Codex. Запрос не отправлен.');
      const messages: string[] = [];
      for (const turn of turns) {
        if (!Array.isArray(turn.items)) throw Error('Не удалось проверить прежний контекст Codex. Запрос не отправлен.');
        for (const item of turn.items) {
          if (item.type !== 'userMessage') continue;
          for (const part of item.content) if (part.type === 'text') messages.push(part.text);
        }
      }
      if (options.legacyProcedureCheck(messages)) throw Error(blocked);
    }
    if (thread.sandbox?.type === 'dangerFullAccess' && thread.approvalPolicy === 'never' &&
        thread.cwd === options.folder && threadId && (!options.resumeId || threadId === options.resumeId))
      options.onUnrestrictedCodex?.();
    options.onSessionId(threadId);
    if (options.interrupt.aborted || options.stop.aborted) return false;
    if (options.compact) {
      dispatched = true;
      options.onDispatching();
      await request('thread/compact/start', { threadId }, options.onAccepted);
      return await result;
    }
    const match = text.match(/^\/([^\s]+)(?=\s|$)/);
    const skills = match && !options.vmExec ? (await slashCommands('codex', options.folder)).filter(skill => skill.name === match[1]) : [];
    const skill = skills.length === 1 ? skills[0] : undefined;
    if (options.interrupt.aborted || options.stop.aborted) return false;
    if (options.verifySubscription) {
      await options.verifySubscription();
      if (options.interrupt.aborted || options.stop.aborted) return false;
    }
    const turn: TurnStartParams = { threadId, model: options.model, effort: options.reasoning, summary: 'auto', input: [{ type: 'text', text, text_elements: [] }, ...(skill?.path ? [{type: 'skill' as const, name: skill.name, path: skill.path}] : []), ...imageInput(images)] };
    dispatched = true;
    options.onDispatching();
    await request('turn/start', turn, started => {
      turnId = started.turn.id;
      options.onAccepted();
      const early = earlyCompletions.get(started.turn.id);
      earlyCompletions.clear();
      if (early) complete(early);
      else if (started.turn.status && started.turn.status !== 'inProgress') {
        finished = true;
        succeeded = started.turn.status === 'completed';
        finish(succeeded);
      }
    });
    onAbort(options.interrupt, () => {
      disableSteer();
      request('turn/interrupt', { threadId, turnId }).catch(() => {});
    });
    onAbort(options.stop, disableSteer);
    const active = !finished && !options.interrupt.aborted && !options.stop.aborted;
    if (options.onSteer && active && typeof turnId === 'string' && turnId) {
      steering = true;
      options.onSteer(async (text, onDispatching, onLateAcceptance, pictures = []) => {
        if (!steering || options.interrupt.aborted || options.stop.aborted) return 'rejected';
        const params = { threadId, expectedTurnId: turnId, input: [{ type: 'text', text, text_elements: [] }, ...imageInput(pictures)] };
        onDispatching();
        hasImages ||= pictures.length > 0;
        let expired = false;
        const reply = request('turn/steer', params, response => {
          if (expired && response?.turnId === turnId) onLateAcceptance?.();
        });
        let timer!: Timer;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            expired = true;
            if (onLateAcceptance) {
              lateReplies.add(reply);
              const cleanup = () => lateReplies.delete(reply);
              void reply.then(cleanup, cleanup);
            }
            reject(new Error('delivery_uncertain: turn/steer ACK timeout'));
          }, harnessTiming.steerDeadlineMs);
        });
        const ack = Promise.race([reply, timeout]);
        pending.add(ack);
        try {
          const response = await ack;
          if (response?.turnId !== turnId) throw new Error('Codex не подтвердил turnId');
          return 'accepted';
        } catch (error) {
          const code = error instanceof Error ? (error.cause as { code?: number })?.code : undefined;
          disableSteer();
          // Older CLIs may not implement the method. Invalid parameters include a stale expectedTurnId.
          if (code === -32601 || code === -32602 || code === -32600) return 'rejected';
          throw error;
        } finally {
          clearTimeout(timer);
          pending.delete(ack);
        }
      }, true);
    }
    return await result;
  } catch (error) {
    if ((options.interrupt.aborted || options.stop.aborted) && !dispatched) return false;
    if (options.ephemeralFrames && dispatched) throw Error('Временный сеанс просмотра меню прерван');
    throw error;
  } finally {
    vmStop.abort();
    clearPreview();
    disableSteer();
    // turn/completed can precede the reply. Keep stdout open only until the outstanding ACK deadlines.
    await Promise.allSettled(pending);
    // A busy server can write turn/completed just before the delayed steer reply.
    if (lateReplies.size && !options.stop.aborted) {
      let timer!: Timer;
      await Promise.race([Promise.allSettled(lateReplies), new Promise(resolve => {
        timer = setTimeout(resolve, 1000);
      })]);
      clearTimeout(timer);
    }
    const graceful = process.platform === 'win32' && succeeded && !options.interrupt.aborted && !options.stop.aborted;
    await harness.close(graceful);
    await done;
  }
};

// Запросы к лимитам идут через отдельный app-server, чтобы не мешать ходам сессий.
function checkSubscription(account: any, digest: string) {
  if (account?.type !== 'chatgpt' || !account.email || !account.planType ||
      createHash('sha256').update(JSON.stringify([account.email,account.planType])).digest('hex') !== digest)
    throw Error('Подписка Codex не подтверждена');
}

export function codexSubscription(digest: string) {
  return codexLimitRequest('account/rateLimits/read', { excludeResetCreditDetails:true }, digest);
}

async function codexLimitRequest(method: string, params: object, digest?: string) {
  const p = Bun.spawn(['codex', 'app-server'], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
  const deadline = setTimeout(() => p.kill('SIGKILL'), 15_000);
  const send = (message: object) => { p.stdin.write(JSON.stringify(message) + '\n'); p.stdin.flush(); };
  let result: any;
  try {
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'secretary', version: '0.1.0' }, capabilities: null } });
    send({ method: 'initialized' });
    if (digest) send({id:3,method:'account/read',params:{refreshToken:false}});
    else send({ id: 2, method, params });
    await readJsonLines(p.stdout, message => {
      if (digest && message.id === 3) {
        checkSubscription(message.result?.account, digest);
        send({id:2, method, params});
      }
      if (message.id !== 2) return;
      if (message.error) throw new Error(message.error.message, {cause:message.error});
      result = message.result;
      return false;
    });
  } finally {
    clearTimeout(deadline);
    p.kill('SIGKILL');
    await p.exited;
  }
  if (!result) throw new Error('Codex не ответил на запрос лимитов');
  return result;
}

export function codexRateLimits() {
  return codexLimitRequest('account/rateLimits/read', { excludeResetCreditDetails: true });
}

export async function consumeCodexReset(idempotencyKey: string) {
  const { outcome } = await codexLimitRequest('account/rateLimitResetCredit/consume', { idempotencyKey });
  if (!['reset', 'alreadyRedeemed', 'noCredit', 'nothingToReset'].includes(outcome))
    throw new Error('Codex вернул неизвестный результат сброса');
  return { outcome };
}

// Host derives proposals only from explicit owner corrections. No review thread.
codexTurn.ownerProcedures = true;
