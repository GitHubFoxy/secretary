import { expect, test } from 'bun:test';
import { capacity, workerGuard, resourceFailure } from './resources';

test('cgroup v2: общее ограничение родителя и занятые соседями ресурсы', () => {
  const files: Record<string,string> = {
    '/proc/self/cgroup':'0::/tenant/host',
    '/proc/meminfo':'MemTotal: 1048576 kB\nMemAvailable: 524288 kB',
    '/sys/fs/cgroup/tenant/host/memory.max':'max',
    '/sys/fs/cgroup/tenant/memory.max':'268435456',
    '/sys/fs/cgroup/tenant/memory.current':'201326592',
    '/sys/fs/cgroup/tenant/cpu.max':'50000 100000',
    '/sys/fs/cgroup/tenant/host/cpu.max':'200000 100000',
    '/sys/fs/cgroup/tenant/pids.max':'80',
    '/sys/fs/cgroup/tenant/pids.current':'77',
    '/sys/fs/cgroup/tenant/host/memory.pressure':'some avg10=2.50 avg60=0.11',
  };
  const sample = capacity(path=>files[path],8);
  expect(sample).toMatchObject({memoryBytes:268435456,availableBytes:67108864,cpu:0.5,tasksLeft:3,
    stallPercent10s:{memory:2.5,cpu:null,io:null}});
  expect(workerGuard(sample)).toBe('TASK_RESERVE');
  expect(workerGuard({...sample,tasksLeft:null})).toBe('MEMORY_RESERVE');
  expect(workerGuard(capacity(()=>undefined,1))).toBeUndefined();
});

test('текст ошибки и код выхода не доказывают ресурсный сбой', () => {
  expect(resourceFailure(new Error('exit 137: ENOMEM'))).toBeUndefined();
  expect(resourceFailure({code:'OOM'})).toBeUndefined();
  expect(resourceFailure(Object.assign(new Error(),{code:'EAGAIN'}))).toBeUndefined();
});
