import { nodeImages, withoutImageEcho } from './images';
import { validNodeFolder } from './node-folder.js';
import { hostPath, secretaryFolder } from './config';
import type { Harness } from './harnesses';
import type { Steer, Turn, TurnOptions } from './harness';
import { nodeProxy, type McpResult } from './node-proxy';

type Start = {
  type: 'start'; vm?:boolean; images?:unknown; turnId: string; sessionId: number; harness: Harness; text: string; mcp: boolean; steer?: boolean; preview?: boolean;
  options: Pick<TurnOptions, 'folder' | 'model' | 'reasoning' | 'resumeId' | 'compact' | 'mcpRole' | 'systemPrompt'>;
};
type Steering = { type: 'steer'; turnId: string; messageId: string; generation: number; text: string };
type Command = Steering | Start | McpResult | { type: 'stop' | 'interrupt'; turnId: string };

export function nodeTurns(executors: Partial<Record<Harness, Turn>>, claim: (id: string) => boolean, send: (frame: object) => void,
  vm?:()=>import('./vm').BackgroundVM | undefined) {
  const active = new Map<string, {
    sessionId: number; stop: AbortController; interrupt: AbortController;
    steer(frame: Steering): Promise<void>;
    proxy?: ReturnType<typeof nodeProxy>; done: Promise<void>;
  }>();

  function start(frame: Start) {
    const { turnId, sessionId, harness, options, text } = frame;
    if (!turnId || typeof turnId !== 'string' || !Number.isSafeInteger(sessionId)) throw new Error('Invalid start');
    if (!claim(turnId)) return;
    let seq = 0;
    const emit = (message: object) => send({ ...message, turnId, seq: ++seq });
    if ([...active.values()].some(t => t.sessionId === sessionId))
      return emit({ type: 'finish', ok: false, error: 'Session уже занята' });

    const stop = new AbortController(), interrupt = new AbortController();
    let accepted = false, finished = false, generation = 0;
    let sender: Steer | null = null;
    const seen = new Set<string>();
    const live = () => !finished && !stop.signal.aborted && !interrupt.signal.aborted;
    function publish(next: Steer | null) {
      if (!live() || sender === next) return;
      sender = next;
      if (accepted) announce();
    }
    function announce() {
      generation = seq + 1;
      emit({ type: 'steerReady', ready: !!sender });
    }
    async function steer(request: Steering) {
      const { messageId, text } = request;
      if (!frame.steer || finished || typeof messageId !== 'string' || !messageId || seen.has(messageId)) return;
      seen.add(messageId);
      let status: 'accepted' | 'rejected' | 'delivery_uncertain' = 'rejected';
      if (accepted && live() && sender && request.generation === generation && typeof text === 'string') {
        let dispatched = false;
        try {
          status = await sender(text, () => {
            if (!live() || request.generation !== generation) throw new Error('Steer unavailable');
            dispatched = true;
          });
        } catch {
          if (dispatched) status = 'delivery_uncertain';
        }
      }
      if (!finished) emit({ type: 'steerResult', messageId, status });
    }
    async function run() {
      let ok = false, error: string | undefined;
      let proxy;
      try {
        const images=nodeImages(frame.images,harness);
        if (images.length && options.compact) throw Error('Нельзя приложить фото к сжатию');
        const execute = Object.hasOwn(executors, harness) && executors[harness];
        if (!execute) throw new Error('Harness недоступен на Node');
        const { folder, model, reasoning, resumeId, compact, mcpRole, systemPrompt } = options;
        if (frame.vm ? (folder!=='/workspace' || harness!=='codex') : !validNodeFolder(folder, process.platform)) throw new Error('Неверный путь на Node');
        if (frame.mcp === true && mcpRole !== 'worker') {
          proxy = nodeProxy(turnId, send);
          active.get(turnId)!.proxy = proxy;
        }
        const invoke = (vmExec?:import('./vm').Provider['exec'])=>execute({
          folder: vmExec ? secretaryFolder : hostPath(folder), model, reasoning, resumeId, compact, vmExec,
          systemPrompt:vmExec ? [systemPrompt,'Рабочая машина — фоновая Linux VM. Любые команды и проверку файлов выполняй ТОЛЬКО через vm_exec. Каталог /workspace. Основной компьютер не является целью.'].join('\n') : systemPrompt,
          mcpRole, mcpRoot: vmExec ? undefined : secretaryFolder, mcpUrl: proxy?.mcpUrl, mcpToken: proxy?.mcpToken,
          stop: stop.signal, interrupt: interrupt.signal,
          onDispatching() {}, // Host records dispatch before sending start.
          onSteer: frame.steer === true ? publish : undefined,
          onAccepted() {
            if (accepted || finished) return;
            accepted = true;
            emit({ type: 'accepted' });
            if (sender && live()) announce();
          },
          onSessionId: id => emit({ type: 'sessionId', id }),
          onPreview: frame.preview === true ? text => emit({ type:'preview', text }) : undefined,
          onEvent: event => {
            if (images.length) event=withoutImageEcho(event);
            if (event) emit({ type: 'event', event });
          },
        }, text, images);
        if (frame.vm) {
          const machine=vm?.();
          if (!machine) throw Error('Фоновая машина отключена');
          ok=await machine.use(invoke);
        } else ok=await invoke();
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
      } finally {
        finished = true;
        await proxy?.close();
        active.delete(turnId);
        emit({ type: 'finish', ok, error });
      }
    }
    active.set(turnId, { sessionId, stop, interrupt, steer, done: Promise.resolve().then(run) });
  }

  return {
    receive(frame: Command) {
      if (frame.type === 'start') return start(frame);
      const turn = active.get(frame.turnId);
      if (frame.type === 'steer') return void turn?.steer(frame);
      if (frame.type === 'mcpResult') turn?.proxy?.result(frame);
      if (frame.type === 'stop' || frame.type === 'interrupt') turn?.[frame.type].abort();
    },
    async shutdown() {
      for (const turn of active.values()) turn.stop.abort();
      await Promise.all([...active.values()].map(turn => turn.done));
    },
  };
}
