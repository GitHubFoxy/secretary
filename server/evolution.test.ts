import { serveMcp } from './mcp';
import { test, expect } from 'bun:test';
import { openDatabase } from './database';
import { Sessions } from './sessions';
import { Evolution } from './evolution';
import { chatTranscript } from './chat';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const kind = 'Сортировка';
const fix = 'Исправь: по убыванию, без повторов, укажи количество';
const update = 'Исправь: по возрастанию, с повторами';
const task = (n: number) => 'Сортировка: 2, 2, ' + n;

test('owner corrections survive Host restart and change fresh results only after approval', async () => {
  const dir = mkdtempSync(tmpdir() + '/procedure-');
  const normal: string[] = [];
  function start() {
    const db = openDatabase(dir + '/host.db');
    const sessions = new Sessions(db, {
      turns: {
        claude: async (options, text) => {
          normal.push(text);
          options.onDispatching();
          options.onAccepted();
          options.onEvent({ type: 'result', result: 'обычный' });
          return true;
        },
      },
      onEvent() {},
      onChange() {},
      checkModel: async () => {},
    });
    sessions.load('/nonexistent');
    const parent = sessions.get(1);
    const view = () => sessions.facts.view(1);
    const decide = (action: string, version = 0) =>
      sessions.facts.procedure({
        id: 1,
        scope: view().scope,
        action,
        version,
        kind,
        revision: view().evolution!.revision,
      });
    async function send(text: string, owner = true, immediate = false, id = crypto.randomUUID()) {
      parent.send(text, [], immediate, false, undefined, [], id, undefined, false, owner);
      await Bun.sleep(0);
      return (
        db
          .query(
            "SELECT json_extract(json,'$.result') AS answer FROM events WHERE json_extract(json,'$.type')='result' ORDER BY rowid DESC LIMIT 1",
          )
          .get() as any
      )?.answer;
    }
    return { db, decide, send, skill: () => view().evolution!.skills[0] };
  }
  let h = start();
  function restart() {
    h.db.close();
    h = start();
  }
  try {
    h.decide('enable');
    await h.send(task(9), false);
    await h.send(fix);
    await h.send(task(9), true, true);
    await h.send(fix);
    expect(h.skill().signals).toBe(0);
    expect(await h.send(task(10))).toBe('2, 2, 10');
    await h.send(fix);
    expect(h.skill().signals).toBe(1);
    restart();
    await h.send(task(11));
    await h.send(fix);
    restart();
    expect(h.skill().pending?.examples).toHaveLength(2);
    expect(await h.send(task(12))).toBe('2, 2, 12');
    h.decide('approve');
    restart();
    expect(await h.send(task(13))).toBe('13, 2\nКоличество: 2');
    await h.send(update);
    await h.send(task(14));
    await h.send(update);
    h.decide('approve');
    expect(await h.send(task(15))).toBe('2, 2, 15');
    h.decide('restore', 1);
    expect(await h.send(task(16))).toBe('16, 2\nКоличество: 2');
    expect(chatTranscript(h.db, 1)).not.toContain('16, 2');
    expect(normal.length).toBe(4);
  } finally {
    h.db.close();
    rmSync(dir, { recursive: true });
  }
});

function setup() {
  const db = openDatabase(':memory:');
  const e = new Evolution(db);
  let cursor = 0;
  let now = 1000;
  const decide = (action: string, version = 0, revision = e.view().revision) =>
    e.decide(action, kind, version, revision, now);
  decide('enable');
  function send(text: string) {
    const turn = e.begin({ requestId: crypto.randomUUID(), text }, now);
    if (turn) e.finish(turn, ++cursor, now);
    return turn?.answer;
  }
  function example(n: number, correction = fix) {
    send(task(n));
    send(correction);
  }
  return { db, e, send, example, decide, skill: () => e.view(now).skills[0], advance: (ms: number) => (now += ms) };
}

test('induce a procedure from corrected results, ignore impossible or ambiguous examples', () => {
  const { e, send } = setup();
  send('Статистика: 3, 10');
  send('Правильно: 13');
  send('Статистика: 3, 10, 3');
  send('Правильно: 42');
  expect(e.view().skills[1].signals).toBe(0);
  for (const n of [10, 11]) {
    send('Статистика: 3, ' + n + ', 3');
    send('Правильно: ' + (n + 6));
  }
  const v = e.view();
  expect(v.skills[1].pending?.files['SKILL.md']).toContain('Вычисли сумму');
  e.decide('approve', 'Статистика', 0, v.revision);
  expect(send('Статистика: -5, 1, 1, 20')).toBe('17');
});

test('windows, reordered duplicates, conflicting corrections and rejection across reopen', () => {
  const { db, advance, example, send, skill, decide } = setup();
  send(task(7));
  advance(1800001);
  send(fix);
  expect(skill().signals).toBe(0);
  example(10);
  send('Сортировка: 10, 2, 2');
  send(fix);
  expect(skill().pending).toBeUndefined();
  advance(30 * 86400000 + 1);
  example(11);
  expect(skill().pending).toBeUndefined();
  example(12, update);
  expect(skill().pending).toBeUndefined();
  example(13, update);
  expect(skill().pending?.examples.length).toBe(2);
  decide('reject');
  example(14, update);
  example(15, update);
  expect(new Evolution(db).view().skills[0].pending).toBeUndefined();
  decide('unblock');
  example(16, update);
  example(17, update);
  expect(skill().pending).toBeDefined();
});

test('atomic decisions, lock, pin, archive, dry run and rollback with missing blob', () => {
  const { db, e, example, send, skill, decide } = setup();
  example(10);
  example(11);
  decide('lock');
  expect(() => decide('approve')).toThrow();
  decide('unlock');
  const revision = e.view().revision;
  db.run("CREATE TRIGGER broken BEFORE INSERT ON procedure_log BEGIN SELECT RAISE(ABORT,'disk full'); END");
  expect(() => decide('approve')).toThrow();
  expect(skill().active).toBe(0);
  db.run('DROP TRIGGER broken');
  decide('approve', 0, revision);
  decide('approve', 0, revision);
  expect(() => decide('reject', 0, revision)).toThrow();
  expect(skill().versions.length).toBe(1);
  decide('pin');
  expect(() => decide('archive')).toThrow();
  decide('unpin');
  const before = e.view().revision;
  expect(e.view(1000 + 91 * 86400000).skills[0].stale).toBe(true);
  expect(e.view().revision).toBe(before);
  decide('archive');
  expect(send(task(12))).toBeUndefined();
  decide('restore', 1);
  example(13, update);
  example(14, update);
  decide('approve');
  const v = e.view();
  db.run('DELETE FROM procedure_blobs WHERE hash=?', [v.skills[0].versions[0].hash]);
  expect(() => decide('restore', 1, v.revision)).toThrow();
  expect(send(task(15))).toBe('2, 2, 15');
});

test('late result, secret, reset and disabled controls cannot train', () => {
  const { db, e, send, example, skill, decide } = setup();
  const late = e.begin({ text: task(10), requestId: crypto.randomUUID() }, 1000)!;
  decide('disable');
  e.finish(late, 42, 1000);
  expect(send(task(11))).toBeUndefined();
  decide('enable');
  send(fix);
  send(task(12));
  send('Правильно: PRIVATE_CANARY@example.org');
  expect(skill().signals).toBe(0);
  example(13);
  e.invalidate();
  expect(skill().signals).toBe(0);
  expect(JSON.stringify(e.view())).not.toContain('PRIVATE_CANARY');
  for (const table of ['procedure_log', 'procedure_state', 'procedure_blobs'])
    expect(JSON.stringify(db.query('SELECT * FROM ' + table).all())).not.toContain('PRIVATE_CANARY');
});

test('explicit draft still requires approval, ordinary confirmation needs two sessions', () => {
  const { send, skill, decide } = setup();
  send(task(9));
  send('Сохрани как навык: по убыванию, с повторами');
  expect(skill().pending?.examples).toHaveLength(1);
  expect(send(task(10))).toBe('2, 2, 10');
  decide('reject');
  for (const n of [12, 13]) {
    send(task(n));
    send('Подтверждаю: по возрастанию, с повторами');
  }
  expect(skill().pending?.examples).toHaveLength(2);
  expect(skill().active).toBe(0);
});

test('owner scope is bound to the Host and a valid Secretary MCP token cannot manage procedures', async () => {
  function host() {
    const db = openDatabase(':memory:');
    const sessions = new Sessions(db, { turns: { claude: async () => false }, onEvent() {}, onChange() {}, checkModel: async () => {} });
    sessions.load('/nonexistent');
    return { sessions, db, scope: sessions.facts.view(1).scope };
  }
  const a = host();
  const b = host();
  const server = serveMcp(a.sessions, { port: 0, root: '/nonexistent', listModels: async () => [] });
  try {
    const cmd = { id: 1, scope: a.scope, action: 'enable', revision: 0, version: 0, kind } as const;
    expect(() => b.sessions.facts.procedure(cmd)).toThrow();
    const token = a.sessions.get(1).context.mcpToken!;
    async function rpc() {
      return fetch(server.url + 'mcp/1', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ id: 1, method: 'tools/call', params: { name: 'procedureDecision', arguments: cmd } }),
      });
    }
    const response = await rpc();
    expect(response.status).toBe(200);
    expect((await response.json() as any).result.isError).toBe(true);
    a.sessions.renewToken(1);
    expect((await rpc()).status).toBe(401);
    expect(a.sessions.facts.evolution.view().enabled).toBe(false);
    expect(b.sessions.facts.evolution.view().enabled).toBe(false);
  } finally {
    server.stop(true);
    a.db.close();
    b.db.close();
  }
});
