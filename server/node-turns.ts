import { claudeTurn } from './claude';
import { codexTurn } from './codex';
import { agyTurn, opencodeTurn } from './opencode';
import { hostPath, secretaryFolder } from './config';
import type { Harness } from './harnesses';
import type { Turn, TurnOptions } from './harness';
import { nodeProxy, type McpResult } from './node-proxy';

const adapters: Record<Harness, Turn> = { claude: claudeTurn, codex: codexTurn, opencode: opencodeTurn, agy: agyTurn };
type Start = {
  type: 'start'; turnId: string; sessionId: number; harness: Harness; text: string; mcp: boolean;
  options: Pick<TurnOptions, 'folder' | 'model' | 'reasoning' | 'resumeId' | 'compact' | 'mcpRole' | 'systemPrompt'>;
};
type Command = Start | McpResult | { type: 'stop' | 'interrupt'; turnId: string };

export function nodeTurns(harnesses: Harness[], claim: (id: string) => boolean, send: (frame: object) => void) {
  const active = new Map<string, {
    sessionId: number; stop: AbortController; interrupt: AbortController;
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
    async function run() {
      let ok = false, error: string | undefined;
      let proxy;
      try {
        if (!harnesses.includes(harness)) throw new Error('Harness недоступен на Node');
        const { folder, model, reasoning, resumeId, compact, mcpRole, systemPrompt } = options;
        if (frame.mcp === true && mcpRole !== 'worker') {
          proxy = nodeProxy(turnId, send);
          active.get(turnId)!.proxy = proxy;
        }
        ok = await adapters[harness]({
          folder: hostPath(folder), model, reasoning, resumeId, compact, systemPrompt,
          mcpRole, mcpRoot: secretaryFolder, mcpUrl: proxy?.mcpUrl, mcpToken: proxy?.mcpToken,
          stop: stop.signal, interrupt: interrupt.signal,
          onDispatching() {}, // Host records dispatch before sending start.
          onAccepted: () => emit({ type: 'accepted' }),
          onSessionId: id => emit({ type: 'sessionId', id }),
          onEvent: event => emit({ type: 'event', event }),
        }, text, []);
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
      } finally {
        await proxy?.close();
        active.delete(turnId);
        emit({ type: 'finish', ok, error });
      }
    }
    active.set(turnId, { sessionId, stop, interrupt, done: Promise.resolve().then(run) });
  }

  return {
    receive(frame: Command) {
      if (frame.type === 'start') return start(frame);
      const turn = active.get(frame.turnId);
      if (frame.type === 'mcpResult') turn?.proxy?.result(frame);
      if (frame.type === 'stop' || frame.type === 'interrupt') turn?.[frame.type].abort();
    },
    async shutdown() {
      for (const turn of active.values()) turn.stop.abort();
      await Promise.all([...active.values()].map(turn => turn.done));
    },
  };
}
