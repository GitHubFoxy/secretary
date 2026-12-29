import fs from 'node:fs';
import { isAbsolute } from 'node:path';

const maxOutput = 4096;

async function invoke(path:string, operation:'cool'|'status', signal:AbortSignal) {
  // Recheck the file before both launches. lstat rejects a symlink even
  // when its target would be trusted. The owner must secure parent directories.
  const file = fs.lstatSync(path);
  if (!file.isFile() || (file.mode & 0o022) || (file.uid !== 0 && file.uid !== process.geteuid?.())) return;
  fs.accessSync(path, fs.constants.X_OK);
  const started = Date.now();
  const child = Bun.spawn([path, operation], {
    cwd:'/', env:{HOME:process.env.HOME, PATH:'/usr/bin:/bin'},
    stdin:'ignore', stdout:'pipe', stderr:'ignore',
  });
  const reader = child.stdout.getReader();
  function stop() {
    if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
    void reader.cancel().catch(() => {});
  }
  signal.addEventListener('abort', stop, {once:true});
  try {
    const bytes = Buffer.alloc(maxOutput);
    let size = 0;
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      if (size + value.length > maxOutput) return;
      bytes.set(value, size);
      size += value.length;
    }
    if (await child.exited !== 0 || signal.aborted) return;
    return {started, ended:Date.now(), bytes:bytes.subarray(0,size)};
  } finally {
    signal.removeEventListener('abort', stop);
    if (child.exitCode === null && !child.killed) stop();
    reader.releaseLock();
    await child.exited;
  }
}

// Only the owner configures the executable. A completed write is never retried.
export async function coolAC(path:string, signal:AbortSignal, authorized:()=>boolean):Promise<boolean> {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\0\r\n]/.test(path)) return false;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  const permitted = () => !deadline.aborted && authorized() === true && !deadline.aborted;
  try {
    if (!permitted() || !await invoke(path,'cool',deadline)) return false;
    if (!permitted()) return false;
    const status = await invoke(path,'status',deadline);
    if (!status || !permitted()) return false;
    const line = new TextDecoder('utf-8',{fatal:true}).decode(status.bytes).replace(/\r?\n$/, '');
    if (/[\r\n]/.test(line)) return false;
    const state = JSON.parse(line);
    return state?.power === true && state.mode === 'cool' && Number.isSafeInteger(state.observedAt) &&
      state.observedAt >= status.started && state.observedAt <= status.ended &&
      Date.now() - state.observedAt <= 3000;
  } catch {
    // Process errors can contain private paths or output.
    return false;
  }
}
