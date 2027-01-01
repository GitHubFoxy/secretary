import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { capacity, workerGuard, WorkerPressure } from './resources';

// DelegateSubgroup keeps the Host in a separate leaf. Never move a running Host
// or modify controllers outside the service delegated to this process.
function delegatedRoot() {
  if (process.platform !== 'linux' || process.env.SYSTEMD_EXEC_PID !== String(process.pid)) return;
  const path = readFileSync('/proc/self/cgroup','utf8').trim().match(/^0::(\/.*\.service)\/control$/)?.[1];
  if (path && !path.split('/').includes('..')) return '/sys/fs/cgroup'+path;
}

const controllers = '+cpu +memory +pids';
function preparePool() {
  const root = delegatedRoot();
  if (!root) return {mode:'preflight'} as const;
  const pool = root+'/workers';
  const {memoryBytes,cpu,tasksLeft} = capacity();
  if (!memoryBytes) throw Error('missing memory limit');
  const limits = {
    memoryBytes: Math.floor(memoryBytes * 0.6),
    cpu: Math.max(0.01,cpu * 0.75),
    tasks: Math.max(1,Math.min(512,Math.floor((tasksLeft ?? 1024)/2))),
  };
  writeFileSync(root+'/cgroup.subtree_control',controllers);
  mkdirSync(pool,{recursive:true});
  writeFileSync(pool+'/memory.max',String(limits.memoryBytes));
  writeFileSync(pool+'/memory.swap.max','0');
  writeFileSync(pool+'/cpu.max',Math.floor(limits.cpu*100000)+' 100000');
  writeFileSync(pool+'/pids.max',String(limits.tasks));
  writeFileSync(pool+'/cgroup.subtree_control',controllers);
  return {mode:'cgroup-v2',pool,limits} as const;
}

let configured: ReturnType<typeof preparePool> | {mode:'unavailable'} | undefined;
function workerPool() {
  if (!configured) {
    try { configured = preparePool(); }
    catch { configured = {mode:'unavailable'}; }
  }
  return configured;
}

export function workerIsolation() {
  const profile = workerPool();
  if (profile.mode !== 'cgroup-v2') return {mode:profile.mode} as const;
  try {
    const used = (name:string) => Number(readFileSync(profile.pool+'/'+name+'.current','utf8'));
    return {
      mode:profile.mode, limits:profile.limits,
      availableBytes:Math.max(0,profile.limits.memoryBytes-used('memory')),
      tasksLeft:Math.max(0,profile.limits.tasks-used('pids')),
    };
  } catch { return {mode:'unavailable'} as const; }
}

export function workerGroup() {
  const reason = workerGuard(capacity());
  if (reason) throw new WorkerPressure(reason);
  const profile = workerPool();
  if (profile.mode === 'preflight') return;
  if (profile.mode === 'unavailable') throw new WorkerPressure('ISOLATION');
  const remaining = workerIsolation();
  if (remaining.mode !== 'cgroup-v2') throw new WorkerPressure('ISOLATION');
  const reserve = workerGuard(remaining);
  if (reserve) throw new WorkerPressure(reserve);
  const dir = profile.pool+'/'+crypto.randomUUID();
  try {
    mkdirSync(dir);
    writeFileSync(dir+'/memory.oom.group','1');
    if (!existsSync(dir+'/cgroup.kill')) throw Error('missing cgroup.kill');
  } catch {
    if (existsSync(dir)) rmdirSync(dir);
    throw new WorkerPressure('ISOLATION');
  }
  return {
    // The launcher joins before exec, without exposing environment values in argv.
    command(args:string[]) {
      return ['/bin/sh','-c','echo 0 > "$1/cgroup.procs" || exit 125; shift; exec "$@"','worker',dir,...args];
    },
    async finish() {
      const oom = /^oom_kill [1-9]/m.test(readFileSync(dir+'/memory.events','utf8'));
      writeFileSync(dir+'/cgroup.kill','1');
      for (let attempt=0; attempt<50; attempt++) {
        if (/^populated 0$/m.test(readFileSync(dir+'/cgroup.events','utf8'))) break;
        await Bun.sleep(10);
      }
      try { rmdirSync(dir); }
      catch (error) { console.error('Worker cgroup still busy',error); }
      return oom;
    },
  };
}
