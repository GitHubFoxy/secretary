import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Steer, Turn } from './harness';
import { claudeTurn } from './claude';
import { agyTurn, opencodeTurn } from './opencode';

async function run(name: string, turn: Turn, check: (send?: Steer) => Promise<string[]>, legacy = false) {
  const folder = mkdtempSync(join(tmpdir(), 'steer-'));
  const path = process.env.PATH;
  const stop = new AbortController();
  const ready = Promise.withResolvers<void>();
  const handles: (Steer | null)[] = [];
  const file = (name: string) => join(folder, name);
  const fixture = join(import.meta.dir, 'test-fixtures/steer-cli.ts');
  writeFileSync(file(name), `#!/bin/sh\nexec "${process.execPath}" "${fixture}"\n`, { mode: 0o755 });
  if (legacy) writeFileSync(file('legacy'), '');
  process.env.PATH = `${folder}:${path}`;
  const result = turn({
    folder, model: name === 'claude' ? 'claude-test' : 'default', reasoning: null, resumeId: null,
    interrupt: new AbortController().signal, stop: stop.signal,
    onSessionId() {}, onDispatching() {}, onAccepted() {},
    onSteer: send => handles.push(send),
    onEvent(event) {
      if (event.type === 'assistant' || event.params?.update?.sessionUpdate === 'tool_call') ready.resolve();
    },
  }, 'LONG', []);
  try {
    expect(await Promise.race([ready.promise, result])).toBeUndefined();
    const send = handles[0] ?? undefined;
    const expected = await check(send);
    writeFileSync(file('release'), '');
    expect(await result).toBe(true);
    expect(readFileSync(file('executed'), 'utf8').split('\n').filter(Boolean)).toEqual(expected);
    const calls = readFileSync(file('calls'), 'utf8').trim().split('\n');
    expect(calls.filter(line => line === 'prompt')).toHaveLength(1);
    expect(calls.join('')).not.toContain('blocked');
    if (send) {
      expect(handles).toEqual([send, null]);
      expect(await send('stale', () => { throw Error('stale write'); })).toBe('rejected');
    } else expect(handles.filter(Boolean)).toHaveLength(0);
  } finally {
    stop.abort();
    await result.catch(() => {});
    process.env.PATH = path;
    rmSync(folder, { recursive: true, force: true });
  }
}

for (const [name, turn] of [['agy', agyTurn], ['claude', claudeTurn], ['opencode', opencodeTurn]] as const) {
  test(`${name} falls back during a long command without verified steering`, () =>
    run(name, turn, async send => { expect(send).toBeUndefined(); return []; }, name === 'opencode'));
}

test('OpenCode steers the running command once, only after dispatch is recorded', () =>
  run('opencode', opencodeTurn, async send => {
    expect(send).toBeFunction();
    await expect(send!('blocked', () => { throw Error('persist'); })).rejects.toThrow('persist');
    let writes = 0;
    const ack = send!('change', () => writes++);
    expect(writes).toBe(1);
    expect(await ack).toBe('accepted');
    expect(await send!('late', () => writes++)).toBe('rejected');
    expect(writes).toBe(2);
    return ['change'];
  }));

test('OpenCode does not retry an unrecognized receipt', () =>
  run('opencode', opencodeTurn, async send => {
    await expect(send!('unknown', () => {})).rejects.toThrow();
    await expect(send!('rpc-error', () => {})).rejects.toThrow();
    return ['unknown', 'rpc-error'];
  }));

test('OpenCode closes pending steering as uncertain when the prompt ends without ACK', async () => {
  let receipt: Promise<unknown>;
  await run('opencode', opencodeTurn, async send => {
    receipt = send!('lost', () => {}).catch(error => error);
    await send!('barrier', () => {});
    return ['lost', 'barrier'];
  });
  expect(await receipt!).toBeInstanceOf(Error);
});
