import { workerGroup } from './worker-group';
import { WorkerPressure } from './resources';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import type { Image } from './images';
import type { Role } from './external-mcp';

// Only a definite refusal permits retry. After dispatch, a missing ACK means uncertain delivery.
export type Steer = (text: string, onDispatching: () => void, onLateAcceptance?: () => void, images?: Image[]) => Promise<'accepted' | 'rejected'>;

// One turn of a harness. Session owns the queue and history; the adapter only speaks the harness protocol.
// Contract, in order: onSessionId and onEvent any time; onDispatching right before the message is written to the
// harness (from then on a retry could run it twice); onAccepted at most once, when the harness has the message.
// Resolves true when the turn completed successfully.
export type TurnOptions = {
  vmExec?: import('./vm').Provider['exec'];
  ephemeralFrames?: boolean;
  assignmentCheck?: boolean;
  allowCodexSkills?: boolean;
  subscriptionAccount?: string;
  verifySubscription?: () => Promise<void>;
  folder: string; model: string; reasoning: string | null; resumeId: string | null; compact?: boolean;
  todoKey?: string;
  legacyProcedureCheck?: 'blocked' | ((userMessages: string[]) => boolean);
  secretary?: boolean; experimentalMode?: boolean; mcpRoot?: string; mcpRole?: Role; mcpUrl?: string; mcpToken?: string; systemPrompt?: string;
  // Aborted when the owner wants the turn to end. Before dispatch the adapter returns without sending;
  // after it, the adapter asks the harness to stop and kills it if it doesn't within the deadline.
  interrupt: AbortSignal;
  // Aborted to kill the harness at once.
  stop: AbortSignal;
  onUnrestrictedCodex?: () => void;
  onModel?: (model: string, reasoning?: string) => void;
  onSessionId: (id: string) => void;
  onEvent: (event: any) => void;
  onSteer?: (send: Steer | null, supportsImages?: boolean) => void;
  onPreview?: (text: string | null) => void;
  onDispatching: () => void;
  onAccepted: () => void;
};
// Only adapters with independently verified isolation may opt in. Never fall back to a normal CLI.
export type SummaryTurn = (options: Pick<TurnOptions,
  'model' | 'reasoning' | 'interrupt' | 'stop' | 'onDispatching' | 'onAccepted'> & {
  mcpUrl:string; mcpToken:string; systemPrompt:string;
}, text:string) => Promise<string>;
export type IsolatedProcedure = (input: {
  model:string; systemPrompt:string; text:string; signal:AbortSignal;
}) => Promise<string | {text:string; input:number; output:number}>;
export type Turn = ((options: TurnOptions, text: string, images: Image[]) => Promise<boolean>) & {
  isolatedSummary?: SummaryTurn;
  ownerProcedures?: boolean;
  isolatedProcedure?: IsolatedProcedure;
};

export const harnessTiming = { interruptDeadlineMs: 10_000, steerDeadlineMs: 5_000, remoteSteerDeadlineMs: 15_000 };

export function onAbort(signal: AbortSignal, callback: () => void) {
  if (signal.aborted) callback();
  else signal.addEventListener('abort', callback, { once: true });
}

// setsid by absolute path: Bun finds it by name even without PATH, but an absolute path removes
// any doubt about PATH lookup and makes ENOENT messages unambiguous (then it is the cwd, not the binary).
function setsidBinary() {
  for (const path of ['/usr/bin/setsid', '/bin/setsid']) {
    try { if (existsSync(path)) return path; } catch {}
  }
  return 'setsid';
}

function safeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.PATH) return env;
  return { ...env, PATH: process.env.PATH || `${homedir()}/.bun/bin:${homedir()}/.local/bin:/usr/local/bin:/usr/bin:/bin` };
}

// macOS has no setsid executable. Bun's detached mode creates a separate process group there.
// If Secretary itself dies, systemd kills whatever is left (secretary.service uses KillMode=control-group).
export function spawnHarness(args: string[], cwd: string, { interrupt, stop, todoKey, ephemeralFrames, mcpRole, assignmentCheck }: Pick<TurnOptions, 'assignmentCheck' | 'mcpRole' | 'interrupt' | 'stop' | 'todoKey' | 'ephemeralFrames'>, env: NodeJS.ProcessEnv = process.env) {
  // A missing session folder (deleted worktree, moved project) is the usual cause of
  // "ENOENT: no such file or directory, posix_spawn setsid": fail early with a marker
  // that chat.ts turns into a Russian hint, instead of a raw posix_spawn error.
  if (!existsSync(cwd)) throw new Error(`SESSION_FOLDER_MISSING: нет папки ${cwd}`);
  // setsid itself can start even when the target CLI cannot. Detect that before dispatch.
  if (!Bun.which(args[0], { cwd, PATH: safeEnv(env).PATH })) throw new Error('CLI_MISSING');
  // An isolated assignment check runs for a Specialist without any MCP role.
  const group = assignmentCheck || mcpRole === 'worker' || mcpRole === 'specialist' ? workerGroup() : undefined;
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn(process.platform === 'linux' ? [setsidBinary(), ...(group?.command(args) ?? args)] : args, {
      cwd, detached: process.platform === 'darwin', env: {...safeEnv(env), USER_TODO_ACCESS:todoKey}, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    });
  } catch (error) {
    if (group) void group.finish().catch(error=>console.error('Worker cgroup cleanup',error));
    if (error instanceof Error && /posix_spawn|enoent|executable not found/i.test(error.message)) throw new Error(`SPAWN_FAILED: ${error.message}`, {cause:error});
    throw error;
  }
  // Descendants may keep stdout open after the CLI exits. Kill them before waiting for EOF.
  const cleanup = child.exited.then(() => group?.finish()).catch(error => {
    console.error('Worker cgroup cleanup',error);
    return false;
  });
  // The journal keeps the whole stderr; the owner sees its end when the harness dies.
  let stderrTail = '';
  const decoder = new TextDecoder();
  const output = new AbortController();
  const stderr = (async () => { for await (const chunk of outputChunks(child.stderr, output.signal)) { if (ephemeralFrames) continue; process.stderr.write(chunk); stderrTail = (stderrTail + decoder.decode(chunk, { stream: true })).slice(-2000); } })();
  let closed = false;
  let closing: Promise<void> | undefined;
  let deadline: Timer | undefined;
  // After the harness exits its process group lives on while any tool it started does, and Linux does not reuse
  // a pid that is still a process group id, so the group kill below still reaches leftovers and nothing else.
  const kill = () => {
    if (closed) return;
    if (process.platform === 'linux' || process.platform === 'darwin') {
      try { process.kill(-child.pid, 'SIGKILL'); return; }
      catch { /* stop can arrive before setsid creates the group */ }
    }
    child.kill('SIGKILL');
  };
  async function shutdown(graceful: boolean) {
    clearTimeout(deadline);
    if (graceful && child.exitCode === null && child.signalCode === null) {
      // On Windows a forced stop can also terminate GUI processes launched by the CLI.
      const timeout = setTimeout(kill, 1500);
      try {
        try { await child.stdin.end(); }
        catch { kill(); }
        await child.exited;
      } finally { clearTimeout(timeout); }
    } else kill();
    closed = true;
    // A Windows GUI descendant can keep both pipes open indefinitely. All turn ACKs
    // are settled before graceful close, so release our readers without killing it.
    if (graceful) output.abort();
    if (await cleanup) throw new WorkerPressure('OOM');
  }
  onAbort(stop, kill);
  onAbort(interrupt, () => { deadline = setTimeout(kill, harnessTiming.interruptDeadlineMs); });
  return {
    child, outputClosed: output.signal,
    write(message: object) { try { child.stdin.write(JSON.stringify(message) + '\n'); child.stdin.flush(); } catch {} },
    async failure(name: string) {
      // A tool the harness started may still hold stderr open, so the tail is read only briefly after exit.
      await child.exited; await Promise.race([stderr, Bun.sleep(200)]);
      return new Error(`${name} завершился с кодом ${child.exitCode}${stderrTail.trim() ? `: ${stderrTail.trim()}` : ''}`);
    },
    close(graceful = false) {
      // EOF may itself trigger onEof -> close. Share one shutdown and keep stop immediate.
      return closing ??= shutdown(graceful);
    },
  };
}

function outputChunks(stream: ReadableStream<Uint8Array>, signal?: AbortSignal) {
  return signal && process.platform === 'win32' ? readUntilClosed(stream, signal) : stream;
}

async function* readUntilClosed(stream: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = stream.getReader();
  const cancel = () => reader.releaseLock();
  onAbort(signal, cancel);
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return;
      yield chunk.value;
    }
  } catch (error) {
    // releaseLock rejects a pending read without cancelling the underlying pipe.
    if (!signal.aborted) throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export async function readJsonLines(stream: ReadableStream<Uint8Array>, onLine: (message: any) => void | boolean, signal?: AbortSignal) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of outputChunks(stream, signal)) {
    buffer += decoder.decode(chunk, { stream: true });
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line.trim() && onLine(JSON.parse(line)) === false) return;
    }
  }
}
