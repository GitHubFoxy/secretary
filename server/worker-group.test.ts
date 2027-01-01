import { test, expect } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnHarness } from './harness';
import { workerIsolation } from './worker-group';
import { resourceFailure } from './resources';

// Run only inside the disposable unit documented in docs/architecture.md.
test.skipIf(process.env.WORKER_ISOLATION_TEST !== '1')('Worker: OOM дочернего процесса, отмена и доступность управления', async () => {
  const root = '/sys/fs/cgroup'+readFileSync('/proc/self/cgroup','utf8').trim().slice(3).replace(/\/control$/,'');
  expect(root).toMatch(/\/secretary-worker-test-[a-zA-Z0-9-]+\.service$/);
  expect(readFileSync(root+'/memory.max','utf8').trim()).toBe('402653184');
  const isolation = workerIsolation();
  expect(isolation.mode).toBe('cgroup-v2');
  if (isolation.mode !== 'cgroup-v2') throw Error('missing pool');
  expect(isolation.availableBytes).toBeLessThanOrEqual(384*1024**2*0.6);
  expect(isolation.tasksLeft).toBeLessThanOrEqual(512);
  const stop = new AbortController();
  const options = {stop:stop.signal,interrupt:new AbortController().signal};
  const worker = (script:string, mcpRole:'worker'|'specialist'='worker') => spawnHarness(['/bin/sh','-c',script],process.cwd(),{...options,mcpRole});
  const sibling = worker('setsid sleep 60 & echo ready; wait');
  try {
    expect((await sibling.child.stdout.getReader().read()).done).toBe(false);
    for (const context of [{mcpRole:'specialist' as const}, {assignmentCheck:true}]) {
      const probe = spawnHarness(['/bin/cat','/proc/self/cgroup'],process.cwd(),{...options,...context});
      const path = await new Response(probe.child.stdout).text();
      await probe.close();
      expect(path).toContain('.service/workers/');
    }
    for (const role of ['worker','specialist'] as const) {
      const heavy = worker('python3 -I -c "a=bytearray(300*1024**2)" & wait',role);
      await heavy.child.exited;
      expect(await heavy.close().then(()=>undefined,resourceFailure)).toBe('OOM');
      expect(sibling.child.exitCode).toBeNull();
    }
    const control = spawnHarness(['/bin/cat','/proc/self/cgroup'],process.cwd(),{...options,mcpRole:'secretary'});
    expect(await new Response(control.child.stdout).text()).toContain('.service/control');
    await control.close();
    const killed = worker('kill -KILL $$');
    await killed.child.exited;
    await killed.close();
  } finally {
    stop.abort();
    await sibling.close();
  }
  expect(readdirSync(root+'/workers',{withFileTypes:true}).filter(e=>e.isDirectory())).toHaveLength(0);
});
