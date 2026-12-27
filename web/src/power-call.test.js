import {test, expect} from 'bun:test';
import {powerCall} from './power-call.js';

test('Power waits for a connected visible Secretary and consumes native permission once', async()=>{
  let ready = false, pending = true, checks = 0, calls = 0;
  const launch = powerCall({
    ready:()=>ready,
    take:async()=>{ checks++; const start = pending; pending = false; return {start}; },
    open:()=>calls++,
  });
  await launch.check();
  expect(checks).toBe(0);
  ready = true;
  await Promise.all([launch.check(),launch.check(),launch.check()]);
  expect(calls).toBe(1);
  expect(checks).toBe(2);
  await launch.check();
  expect(calls).toBe(1);
});

test('hidden page, disconnect, late result and missing Android method cannot launch a call', async()=>{
  let calls = 0, visible = true;
  const reply = Promise.withResolvers();
  const launch = powerCall({ready:()=>visible,take:()=>reply.promise,open:()=>calls++});
  const old = launch.check();
  launch.invalidate();
  reply.resolve({start:true});
  await old;
  const hidden = launch.check();
  visible = false;
  await hidden;
  const older = powerCall({ready:()=>true,take:async()=>{ throw Error('unavailable'); },open:()=>calls++});
  await older.check();
  expect(calls).toBe(0);
});

test('a later Power invocation survives cancellation of an earlier bridge reply', async()=>{
  const first = Promise.withResolvers(), opened = Promise.withResolvers();
  let requests = 0, calls = 0;
  const launch = powerCall({
    ready:()=>true,
    take:async()=>++requests === 1 ? first.promise : {start:true},
    open:()=>{ calls++; opened.resolve(); },
  });
  const old = launch.check();
  launch.invalidate();
  await launch.check();
  first.resolve({start:true});
  await old;
  await opened.promise;
  expect(requests).toBe(2);
  expect(calls).toBe(1);
});
