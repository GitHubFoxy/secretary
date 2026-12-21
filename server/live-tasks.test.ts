import { chatTranscript } from './chat';
import { expect, test, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { openDatabase } from './database';
import type { Turn, TurnOptions } from './harness';
import { LiveTasks } from './live-tasks';
import { Sessions } from './sessions';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(folder = mkdtempSync(join(tmpdir(), 'live-test-'))) {
  roots.push(folder);
  const db = openDatabase(join(folder, 'test.sqlite'));
  const calls: { options: TurnOptions; text: string; finish(ok: boolean): void }[] = [];
  const turn: Turn = (options, text) => new Promise(resolve => {
    options.onSessionId(options.resumeId ?? crypto.randomUUID());
    options.onDispatching();
    options.onAccepted();
    calls.push({ options, text, finish: resolve });
  });
  const events: string[] = [];
  const sessions = new Sessions(db, {
    turns: { claude: turn }, async checkModel() {}, onChange() {},
    onEvent(_, event) { events.push(event.type); },
  });
  sessions.load(folder);
  return { db, folder, sessions, calls, events, live: new LiveTasks(sessions, db) };
}

test('отдельный Specialist, прогресс, результат и повтор после открытия базы', async () => {
  const { db, folder, calls, live } = setup();
  const { task } = live.run('start', 0, 'проверь /tmp', 'a');
  const first = calls[0];
  expect(first.options.mcpRole).toBe('specialist');
  expect(dirname(first.options.folder)).toBe(folder);
  expect(statSync(first.options.folder).mode & 0o777).toBe(0o700);
  first.options.onEvent({type:'result', result:'смотрю'});
  expect(live.run('status', task, '', '')).toEqual({task, status:'running', progress:'смотрю'});
  first.options.onEvent({type:'result', result:'готово'});
  first.finish(true);
  await Bun.sleep(0);
  expect(calls[1].options.mcpRole).toBe('secretary');
  calls[1].finish(true);
  await Bun.sleep(0);
  db.close();

  const next = setup(folder);
  expect(next.live.run('start', 0, 'проверь /tmp', 'a')).toEqual({task, status:'completed', result:'готово'});
  expect(next.calls).toHaveLength(0);
  expect(() => next.live.run('start', 0, 'подмена', 'a')).toThrow();
  next.live.run('followup', task, 'подробнее', 'b');
  next.live.run('followup', task, 'подробнее', 'b');
  expect(next.calls[0].options.folder).toBe(first.options.folder);
  expect(next.calls[0].text).toBe('подробнее');
  expect(next.sessions.get(task).queue.length).toBe(0);
  next.calls[0].finish(true);
  await Bun.sleep(0);
  next.db.close();
});

test('чужие сессии недоступны, отмена затрагивает только выбранное поручение', async () => {
  const { live, sessions, calls, db, folder } = setup();
  const other = await sessions.create({folder, harness:'claude', model:'opus', reasoning:null, parentId:1});
  for (const id of [1, other.id]) {
    for (const action of ['status','cancel','followup'])
      expect(() => live.run(action, id, action === 'followup' ? 'текст' : '', 'x')).toThrow();
  }
  const {task} = live.run('start', 0, 'один', 'a');
  const second = live.run('start', 0, 'два', 'b');
  live.run('followup', task, 'ещё', 'c');
  expect(() => live.run('followup', second.task, 'ещё', 'c')).toThrow();
  live.run('cancel', task, '', 'd');
  expect(calls[0].options.stop.aborted).toBe(true);
  expect(calls[1].options.stop.aborted).toBe(false);
  calls[0].finish(false);
  calls[1].finish(true);
  await Bun.sleep(0);
  expect(calls).toHaveLength(2);
  expect(live.run('cancel', task, '', 'd')).toEqual({task, status:'cancelled'});
  expect(() => live.run('followup', task, 'ещё', 'e')).toThrow();
  db.run('UPDATE sessions SET folder = ? WHERE id = ?', [folder, second.task]);
  expect(() => live.run('status', second.task, '', '')).toThrow();
  db.close();
});

test('ключи уточнения и отмены сохраняются после перезапуска', async () => {
  const { db, folder, live, calls } = setup();
  const { task } = live.run('start', 0, 'первый ход', 'a');
  expect(live.run('followup', task, 'уточнение', 'b')).toEqual({task, status:'queued'});
  calls[0].finish(true);
  await Bun.sleep(0);
  expect(calls[1].text).toBe('уточнение');
  live.run('cancel', task, '', 'c');
  calls[1].finish(false);
  await Bun.sleep(0);
  db.close();

  const next = setup(folder);
  expect(next.live.run('followup', task, 'уточнение', 'b')).toEqual({task, status:'cancelled'});
  expect(next.live.run('cancel', task, '', 'c')).toEqual({task, status:'cancelled'});
  expect(() => next.live.run('start', 0, 'другая задача', 'c')).toThrow();
  expect(() => next.live.run('followup', task, 'новый ход', 'd')).toThrow();
  expect(next.calls).toHaveLength(0);
  next.db.close();
});

test('после переподключения список и опрос прогресса работают без записи', async () => {
  const { db, live, sessions, folder, calls } = setup();
  await sessions.create({folder, harness:'claude', model:'opus', reasoning:null, parentId:1});
  const ids = ['  собрать\n отчёт ', 'вторая', 'отмена', 'удалена', 'подмена', 'нет папки'].map((text, i) =>
    (live.run('start', 0, text, String(i))).task);
  const [first, second, cancelled, deleted, changed, missing] = ids;
  live.run('cancel', cancelled, '', 'stop');
  for (const call of calls) call.finish(!call.options.stop.aborted);
  await Bun.sleep(0);
  sessions.delete(deleted);
  db.run('UPDATE sessions SET name = ? WHERE id = ?', ['Моя задача', second]);
  db.run('UPDATE sessions SET parent_id = NULL WHERE id = ?', [changed]);
  rmSync(sessions.get(missing).info.folder, {recursive:true});
  db.close();

  const next = setup(folder);
  next.live.run('followup', first, 'как дела?', 'continue');
  next.calls[0].options.onEvent({type:'result', result:'собираю'});
  next.db.run('PRAGMA query_only = ON');
  expect(next.live.list()).toEqual([{id:second, name:'Моя задача'}, {id:first, name:'собрать отчёт'}]);
  for (const key of ['', 'stop', 'unused']) {
    expect(next.live.run('status', first, '', key)).toEqual({task:first, status:'running', progress:'собираю'});
  }
  for (const id of [deleted, changed, missing]) expect(() => next.live.run('status', id, '', '')).toThrow();
  expect(next.calls).toHaveLength(1);
  next.db.run('PRAGMA query_only = OFF');
  next.calls[0].finish(false);
  await Bun.sleep(0);
  next.db.close();
});

test('отчёты Worker и Specialist остаются в чате и контексте без озвучки даже во время звонка', async () => {
  const { db, live, sessions, calls, events, folder } = setup();
  const parent = sessions.get(1);
  const target = Object.assign(() => {}, {signal: new AbortController().signal});
  parent.send('реплика', [], false, true, target, [], crypto.randomUUID(), crypto.randomUUID());
  expect(events).toContain('speech_start');

  const { task } = live.run('start', 0, 'проверка', 'a');
  const worker = await sessions.create({folder, harness:'claude', model:'opus', reasoning:null, parentId:task});
  worker.send('проверь файл');
  calls[2].options.onEvent({type:'result', result:'файл проверен'});
  calls[2].finish(true);
  await Bun.sleep(0);
  calls[1].finish(true);
  await Bun.sleep(0);
  expect(sessions.chatHistory(task, 1)[0]).toMatchObject({
    kind:'report', report:{id:worker.id}, text:'файл проверен',
  });
  expect(chatTranscript(db, task)).toContain('файл проверен');

  calls[3].options.onEvent({type:'result', result:'проверка завершена'});
  calls[3].finish(true);
  await Bun.sleep(0);
  expect(parent.queue.peek()[0].speechTarget).toBeUndefined();
  expect(parent.queue.peek()[0].voice).toBe(false);
  calls[0].finish(true);
  await Bun.sleep(0);
  expect(sessions.chatHistory(1, 1)[0]).toMatchObject({
    kind:'report', report:{id:task}, text:'проверка завершена',
  });
  expect(chatTranscript(db, 1)).toContain('проверка завершена');
  calls[4].options.onEvent({type:'result', result:'Всё готово'});
  calls[4].finish(true);
  await Bun.sleep(0);
  expect(events.filter(type => type.startsWith('speech_'))).toEqual(['speech_start', 'speech_end']);
  expect(events).toContain('secretary_reply');
  db.close();
});
