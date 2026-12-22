import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from './database';
import { serveMcp } from './mcp';
import { opencodeTurn } from './opencode';
import type { Session } from './session';
import { Sessions } from './sessions';

async function until(condition: () => boolean, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Не дождались ' + condition);
    await Bun.sleep(10);
  }
}

const long = 'долгая команда';
type Mode = 'steer' | 'follow_up';

async function scenario(first: 'injected' | 'unsupported', run: (s: Session, steps: () => string[], release: () => void, replay: (message: string, mode: Mode, key: string) => Promise<{ queueId: number; delivery: string }>) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'steer-order-'));
  const folder = join(root, 'specialist');
  mkdirSync(folder);
  const path = process.env.PATH;
  const cli = join(import.meta.dir, 'test-fixtures/steer-session-cli.ts');
  writeFileSync(join(root, 'opencode'), `#!/bin/sh
mode=${first}
if [ -f steps ]; then mode=injected; fi
exec "${process.execPath}" "${cli}" "$mode"
`, { mode: 0o755 });
  const steps = () => readFileSync(join(folder, 'steps'), 'utf8').trim().split('\n');
  const release = () => writeFileSync(join(folder, 'release'), '');
  const db = openDatabase(':memory:');
  const sessions = new Sessions(db, {
    turns: { opencode: opencodeTurn }, checkModel: async () => {}, onChange() {}, onEvent() {},
  });
  sessions.load(root);
  const server = serveMcp(sessions, { port: 0, root });
  process.env.PATH = root + ':' + path;
  try {
    const s = await sessions.create({ harness: 'opencode', folder, model: 'default', reasoning: null, parentId: 1 });
    async function replay(message: string, mode: Mode, clientMessageId: string) {
      const response = await fetch(`${server.url}mcp/1`, {
        method: 'POST', keepalive: false,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${sessions.get(1).context.mcpToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'send', arguments: { id: s.id, message, mode, clientMessageId } } }),
      });
      const { result } = await response.json();
      expect(result.isError).toBeFalsy();
      return JSON.parse(result.content[0].text);
    }
    try {
      await run(s, steps, release, replay);
      expect(s.queue.length).toBe(0);
      expect(s.events().filter(e => ['cancelled', 'delivery_uncertain', 'error'].includes(e.type))).toEqual([]);
    } finally {
      release();
      if (s.info.status === 'running') {
        s.stop();
        await until(() => s.info.status !== 'running');
      }
    }
  } finally {
    process.env.PATH = path;
    server.stop(true);
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const active = (s: Session) => s.events().some(e => e.params?.update?.sessionUpdate === 'tool_call');
const history = (s: Session) => s.events().filter(e => e.type === 'user').map(e => e.message.content);

for (const phase of ['старт', 'активный ход']) {
  for (const modes of ['S', 'F', 'SS', 'FF', 'FS', 'SF', 'SSSSSSSSSSSS', 'FFFFFFFFFFFF', 'SFSFFSSFSFSF']) {
    test(`${phase} A+${modes} (S = steer, F = follow_up)`, () => scenario('injected', async (s, steps, release, replay) => {
      const a = s.sendDelegated(long, 'follow_up', crypto.randomUUID());
      if (phase === 'активный ход') await until(() => active(s));
      else expect(s.deliveryStatus(a.queueId)).toBe('dispatching');
      const batch = [...modes].map((letter, i) => {
        const mode: Mode = letter === 'S' ? 'steer' : 'follow_up';
        const text = String.fromCharCode(66 + i);
        const key = crypto.randomUUID();
        const receipt = s.sendDelegated(text, mode, key);
        expect(s.sendDelegated(text, mode, key)).toEqual(receipt);
        return { text, mode, key, queueId: receipt.queueId };
      });
      const live = batch.filter(m => m.mode === 'steer');
      const later = batch.filter(m => m.mode === 'follow_up');
      await until(() => active(s) && live.every(m => s.deliveryStatus(m.queueId) === 'accepted'));
      for (const { text, mode, key, queueId } of batch) {
        expect(await replay(text, mode, key)).toMatchObject({ queueId, delivery: mode === 'steer' ? 'accepted' : 'queued' });
        expect(() => s.sendDelegated(text, mode === 'steer' ? 'follow_up' : 'steer', key)).toThrow('уже использован');
      }
      const running = ['prompt ' + long, ...live.map(m => 'injected ' + m.text)];
      expect(steps()).toEqual(running);
      release();
      // Each follow-up starts another CLI process. Allow for serial startup under CI load.
      await until(() => s.info.status === 'idle', 4000 + later.length * 1000);
      for (const { text, mode, key, queueId } of later) {
        expect(await replay(text, mode, key)).toMatchObject({ queueId, delivery: 'accepted' });
      }
      expect(steps()).toEqual([...running, 'completed', ...later.map(m => 'prompt ' + m.text)]);
      expect(history(s)).toEqual([long, ...[...live, ...later].map(m => m.text)]);
    }), 25000);
  }
}

test('новый steer не обгоняет уточнение, оставшееся после хода без поддержки steer', () =>
  scenario('unsupported', async (s, steps, release, replay) => {
    s.sendDelegated('A', 'follow_up');
    s.sendDelegated(long, 'steer');
    s.sendDelegated('C', 'steer');
    await until(() => active(s));
    const key = crypto.randomUUID();
    const { queueId } = s.sendDelegated('D', 'steer', key);
    expect(await replay('D', 'steer', key)).toMatchObject({ queueId, delivery: 'queued' });
    release();
    await until(() => s.info.status === 'idle');
    expect(steps()).toEqual(['prompt A', 'prompt ' + long, 'completed', 'prompt C', 'prompt D']);
    expect(history(s)).toEqual(['A', long, 'C', 'D']);
  }));
