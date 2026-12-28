import {test, expect} from 'bun:test';
import {powerCall, powerMicrophoneAllowed} from './power-call.js';

test('Power waits for a connected visible Secretary and consumes native permission once', async()=>{
  let ready = false, pending = 'one', checks = 0, calls = 0;
  const launch = powerCall({
    ready:()=>ready,
    state:async()=>{ checks++; return {id:pending}; },
    take:async id=>{
      const start = pending === id;
      if (start) pending = null;
      return {start};
    },
    open:()=>calls++,
  });
  await launch.check();
  expect(checks).toBe(0);
  ready = true;
  await Promise.all([launch.check(),launch.check(),launch.check()]);
  await launch.check();
  expect(calls).toBe(1);
});

test('hidden page, disconnect, late result and missing Android method cannot launch a call', async()=>{
  let calls = 0, visible = true;
  const reply = Promise.withResolvers();
  const launch = powerCall({ready:()=>visible,state:async()=>({id:'one'}),take:()=>reply.promise,open:()=>calls++});
  const old = launch.check();
  await Promise.resolve();
  launch.invalidate();
  reply.resolve({start:true});
  await old;
  const hidden = launch.check();
  visible = false;
  await hidden;
  const older = powerCall({ready:()=>true,state:async()=>{ throw Error('unavailable'); },open:()=>calls++});
  await older.check();
  expect(calls).toBe(0);
});

test('delayed old take cannot drain a newer ticket before its own take', async()=>{
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  let pending = 'A', calls = 0;
  const ids = [];
  const launch = powerCall({
    ready:()=>true,
    state:async()=>({id:pending}),
    take:async id=>{
      ids.push(id);
      await (id === 'A' ? first : second).promise;
      const start = id === pending;
      if (start) pending = null;
      return {start};
    },
    open:()=>calls++,
  });
  const old = launch.check();
  await Promise.resolve();
  launch.invalidate();
  pending = 'B';
  const next = launch.check();
  first.resolve();
  await old;
  expect(pending).toBe('B');
  expect(calls).toBe(0);
  second.resolve();
  await next;
  expect(ids).toEqual(['A','B']);
  expect(calls).toBe(1);
});

test('a stale state lookup cannot claim even if it observes the new ticket', async()=>{
  const reply = Promise.withResolvers();
  let takes = 0;
  const launch = powerCall({ready:()=>true,state:()=>reply.promise,take:()=>takes++});
  const old = launch.check();
  launch.invalidate();
  reply.resolve({id:'new'});
  await old;
  expect(takes).toBe(0);
});

test('microphone requires an unlocked foreground Activity and a still-visible launch', async()=>{
  let visible = true;
  const valid = ()=>visible;
  const reply = Promise.withResolvers();
  expect(await powerMicrophoneAllowed(async()=>({allowed:true}),valid)).toBe(true);
  expect(await powerMicrophoneAllowed(async()=>({allowed:false}),valid)).toBe(false);
  expect(await powerMicrophoneAllowed(async()=>{ throw Error(); },valid)).toBe(false);
  const old = powerMicrophoneAllowed(()=>reply.promise,valid);
  visible = false;
  reply.resolve({allowed:true});
  expect(await old).toBe(false);
});
