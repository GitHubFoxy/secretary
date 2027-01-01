import { statfs } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { availableParallelism } from 'node:os';

function read(path: string) {
  try { return readFileSync(path,'utf8').trim(); }
  catch { return undefined; } // Optional kernel counters, including PSI.
}

function min(a: number | null, b: number) {
  return Number.isFinite(b) && b >= 0 ? Math.min(a ?? Infinity,b) : a;
}

export function capacity(file = read, parallelism = availableParallelism()) {
  const mem = file('/proc/meminfo');
  let availableBytes = min(null, Number(mem?.match(/^MemAvailable:\s+(\d+)/m)?.[1]) * 1024);
  let memoryBytes = min(null, Number(mem?.match(/^MemTotal:\s+(\d+)/m)?.[1]) * 1024);
  let cpu = parallelism;
  let tasksLeft: number | null = null;
  const root = '/sys/fs/cgroup';
  const group = file('/proc/self/cgroup')?.match(/^0::\/(.*)$/m)?.[1];
  const leaf = group === undefined || group.split('/').includes('..') ? undefined : join(root,group);
  // A sibling can consume headroom under any shared ancestor.
  for (let dir = leaf; dir; dir = dir === root ? undefined : dirname(dir)) {
    const max = Number(file(dir+'/memory.max'));
    memoryBytes = min(memoryBytes,max);
    availableBytes = min(availableBytes,Math.max(0,max-Number(file(dir+'/memory.current'))));
    tasksLeft = min(tasksLeft,Math.max(0,Number(file(dir+'/pids.max'))-Number(file(dir+'/pids.current'))));
    const [quota,period] = file(dir+'/cpu.max')?.split(/\s+/).map(Number) ?? [];
    if (quota > 0 && period > 0) cpu = Math.min(cpu,quota/period);
  }
  function pressure(kind: string) {
    const data = leaf ? file(leaf+'/'+kind+'.pressure') : undefined;
    return min(null,Number((data ?? file('/proc/pressure/'+kind))?.match(/^some avg10=([\d.]+)/m)?.[1]));
  }
  return {cpu,memoryBytes,availableBytes,tasksLeft,
    stallPercent10s:{cpu:pressure('cpu'),memory:pressure('memory'),io:pressure('io')}};
}

export async function hostResources(folder: string) {
  let diskAvailableBytes: number | null = null;
  try {
    const fs = await statfs(folder);
    diskAvailableBytes = fs.bavail * fs.bsize;
  } catch { /* The workspace may not exist yet. */ }
  return {scope:'host',sampledAt:Date.now(),diskAvailableBytes,...capacity()};
}

export function workerGuard({availableBytes,tasksLeft}: Pick<ReturnType<typeof capacity>, "availableBytes" | "tasksLeft">) {
  // Leave room for control turns. Unknown counters do not block dispatch.
  if (tasksLeft !== null && tasksLeft < 16) return 'TASK_RESERVE';
  if (availableBytes !== null && availableBytes < 128 * 1024 ** 2) return 'MEMORY_RESERVE';
}

const reasons = new Map([
  ['ISOLATION','не удалось настроить ограничения cgroup'],
  ['OOM','ядро завершило процесс в группе Worker из-за нехватки памяти'],
  ['TASK_RESERVE','для запуска осталось менее 16 мест для потоков'],
  ['MEMORY_RESERVE','для запуска доступно менее 128 МиБ памяти'],
  ['ENOMEM','не удалось выделить память'], ['ENOSPC','нет места для записи'],
  ['EDQUOT','исчерпана дисковая квота'], ['EMFILE','исчерпан лимит открытых файлов процесса'],
  ['ENFILE','исчерпан системный лимит открытых файлов'],
]);

export class WorkerPressure extends Error {}

export function resourceFailure(error: unknown) {
  if (error instanceof WorkerPressure) return error.message;
  if (error instanceof Error && error.cause instanceof Error) error = error.cause;
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (typeof code === 'string' && code.startsWith('E') && reasons.has(code)) return code;
}

export function workerFailureText(code: string, started = true) {
  const reason = reasons.get(code);
  if (reason) return (started ? 'Работа Worker прервана: ' : 'Worker не запущен: ')+reason+(code.startsWith('E') ? ' ('+code+')' : '')+'. Автоматического повтора не будет.';
}
