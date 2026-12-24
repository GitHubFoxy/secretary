import { afterAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from './database';
import { Sessions } from './sessions';
import { codexTurn } from './codex';

const root = mkdtempSync(join(tmpdir(), 'quick-codex-'));
const bin = join(root, 'bin');
mkdirSync(bin);
writeFileSync(join(bin, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, 'test-fixtures', 'fake-codex.ts')}" "$@"\n`);
chmodSync(join(bin, 'codex'), 0o755);
const oldPath = process.env.PATH;
process.env.PATH = `${bin}:${oldPath}`;
afterAll(() => { process.env.PATH = oldPath; rmSync(root, { recursive: true, force: true }); });

const until = async (check: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timeout');
    await Bun.sleep(5);
  }
};

test('Codex завершился до открытия steer: уточнение не теряется и идёт тем же тредом', async () => {
  const folder = join(root, 'fast');
  mkdirSync(folder);
  const db = openDatabase(':memory:');
  db.run("INSERT INTO sessions (id,parent_id,harness,model,folder,status) VALUES (1,NULL,'codex','test',?,'idle')", [folder]);
  const events: any[] = [];
  const sessions = new Sessions(db, {
    turns: { codex: codexTurn }, checkModel: async () => {}, onChange() {},
    onEvent: (_, event) => { events.push(event); },
  });
  sessions.load(folder);
  const session = sessions.get(1);
  const key = crypto.randomUUID();
  session.send('FAST');
  session.send('уточнение', [], false, false, undefined, [], key, undefined, false, { steer: true });
  await until(() => session.events().filter(e => e.type === 'user').length === 2);
  await until(() => session.info.status === 'idle' && session.queue.length === 0);
  expect(session.events().filter(e => ['cancelled', 'delivery_uncertain'].includes(e.type))).toEqual([]);
  expect(session.events().filter(e => e.type === 'user').map(e => e.message.content)).toEqual(['FAST', 'уточнение']);
  const calls = readFileSync(join(folder, 'calls.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(calls.map(c => c.text)).toEqual(['FAST', 'уточнение']);
  expect(calls[0].text).toBe('FAST');
  const rpc = readFileSync(join(folder, 'rpc.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(rpc).toEqual([
    { method: 'thread/start', threadId: null },
    { method: 'thread/resume', threadId: 'codex-thread' },
  ]);
  expect(existsSync(join(folder, 'steer.log'))).toBe(false);
  expect(session.info.harness_session_id).toBe('codex-thread');
  expect(events.some(e => e.type === 'error')).toBe(false);
  db.close();
});
