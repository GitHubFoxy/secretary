import { LiveChat } from './live-chat';
import { chatTranscript } from './chat';
import { expect, test } from 'bun:test';
import { readdirSync, rmSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { openDatabase } from './database';
import type { TurnOptions } from './harness';
import { LiveStartRejected, LiveTasks } from './live-tasks';
import { setSpecialistModel } from './persona';
import { taskFixture } from './test-fixtures/task-fixture';

const setup = taskFixture();

test('отдельный Specialist, прогресс, результат и повтор после открытия базы', async () => {
  const { db, folder, calls, live } = setup();
  const { task } = await live.run('start', 0, 'проверь /tmp', 'a');
  const first = calls[0];
  expect(first.options.mcpRole).toBe('specialist');
  expect(dirname(first.options.folder)).toBe(folder);
  expect(statSync(first.options.folder).mode & 0o777).toBe(0o700);
  first.options.onEvent({type:'result', result:'смотрю'});
  expect(await live.run('status', task, '', '')).toEqual({task, status:'running', progress:'смотрю'});
  first.options.onEvent({type:'result', result:'готово'});
  first.finish(true);
  await Bun.sleep(0);
  expect(calls[1].options.mcpRole).toBe('secretary');
  calls[1].finish(true);
  await Bun.sleep(0);
  db.close();

  const next = setup(folder);
  expect(await next.live.run('start', 0, 'проверь /tmp', 'a')).toEqual({task, status:'reported', result:'готово'});
  expect(next.calls).toHaveLength(0);
  await expect(next.live.run('start', 0, 'подмена', 'a')).rejects.toThrow();
  await next.live.run('followup', task, 'подробнее', 'b');
  await next.live.run('followup', task, 'подробнее', 'b');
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
      await expect(live.run(action, id, action === 'followup' ? 'текст' : '', 'x')).rejects.toThrow();
  }
  const {task} = await live.run('start', 0, 'один', 'a');
  const second = await live.run('start', 0, 'два', 'b');
  await live.run('followup', task, 'ещё', 'c');
  await expect(live.run('followup', second.task, 'ещё', 'c')).rejects.toThrow();
  await live.run('cancel', task, '', 'd');
  expect(calls[0].options.stop.aborted).toBe(true);
  expect(calls[1].options.stop.aborted).toBe(false);
  calls[0].finish(false);
  calls[1].finish(true);
  await Bun.sleep(0);
  expect(calls).toHaveLength(2);
  expect(await live.run('cancel', task, '', 'd')).toEqual({task, status:'cancelled'});
  await expect(live.run('followup', task, 'ещё', 'e')).rejects.toThrow();
  db.run('UPDATE sessions SET folder = ? WHERE id = ?', [folder, second.task]);
  await expect(live.run('status', second.task, '', '')).rejects.toThrow();
  db.close();
});

test('ключи уточнения и отмены сохраняются после перезапуска', async () => {
  const { db, folder, live, calls } = setup();
  const { task } = await live.run('start', 0, 'первый ход', 'a');
  expect(await live.run('followup', task, 'уточнение', 'b')).toEqual({task, status:'queued'});
  calls[0].finish(true);
  await Bun.sleep(0);
  expect(calls[1].text).toBe('уточнение');
  await live.run('cancel', task, '', 'c');
  calls[1].finish(false);
  await Bun.sleep(0);
  db.close();

  const next = setup(folder);
  expect(await next.live.run('followup', task, 'уточнение', 'b')).toEqual({task, status:'cancelled'});
  expect(await next.live.run('cancel', task, '', 'c')).toEqual({task, status:'cancelled'});
  await expect(next.live.run('start', 0, 'другая задача', 'c')).rejects.toThrow();
  await expect(next.live.run('followup', task, 'новый ход', 'd')).rejects.toThrow();
  expect(next.calls).toHaveLength(0);
  next.db.close();
});

test('после переподключения список и опрос прогресса работают без записи', async () => {
  const { db, live, sessions, folder, calls } = setup();
  await sessions.create({folder, harness:'claude', model:'opus', reasoning:null, parentId:1});
  const ids = await Promise.all(['  собрать\n отчёт ', 'вторая', 'отмена', 'удалена', 'подмена', 'нет папки'].map(async (text, i) =>
    (await live.run('start', 0, text, String(i))).task));
  const [first, second, cancelled, deleted, changed, missing] = ids;
  await live.run('cancel', cancelled, '', 'stop');
  for (const call of calls) call.finish(!call.options.stop.aborted);
  await Bun.sleep(0);
  sessions.delete(deleted);
  db.run('UPDATE sessions SET name = ? WHERE id = ?', ['Моя задача', second]);
  db.run('UPDATE sessions SET parent_id = NULL WHERE id = ?', [changed]);
  rmSync(sessions.get(missing).info.folder, {recursive:true});
  db.close();

  const next = setup(folder);
  await next.live.run('followup', first, 'как дела?', 'continue');
  next.calls[0].options.onEvent({type:'result', result:'собираю'});
  next.db.run('PRAGMA query_only = ON');
  expect(next.live.list()).toEqual([{id:second, name:'Моя задача'}, {id:first, name:'собрать отчёт'}]);
  for (const key of ['', 'stop', 'unused']) {
    expect(await next.live.run('status', first, '', key)).toEqual({task:first, status:'running', progress:'собираю'});
  }
  for (const id of [deleted, changed, missing]) await expect(next.live.run('status', id, '', '')).rejects.toThrow();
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
  parent.send('реплика', [], { voice: true, speechTarget: target, inputFiles: [], clientMessageId: crypto.randomUUID(), callId: crypto.randomUUID() });
  expect(events).toContain('speech_start');

  const { task } = await live.run('start', 0, 'проверка', 'a');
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

test('два LiveTasks во время проверки reasoning создают один Specialist и не допускают подмену', async () => {
  const started = Promise.withResolvers<void>();
  const check = Promise.withResolvers<void>();
  const checks: string[][] = [];
  const { live, sessions, db, folder, calls } = setup(undefined, async (...args) => {
    checks.push(args);
    started.resolve();
    await check.promise;
  });
  setSpecialistModel(folder, { harness:'claude', model:'opus', reasoning:'high' });
  const other = new LiveTasks(sessions, db);
  const first = live.run('start', 0, 'задача', 'same');
  await started.promise;
  const duplicate = other.run('start', 0, 'задача', 'same');
  const connection = openDatabase(join(folder, 'test.sqlite'));
  const concurrent = new LiveTasks(sessions, connection).run('start', 0, 'задача', 'same');
  await expect(other.run('start', 0, 'подмена', 'same')).rejects.toThrow();
  await expect(other.run('cancel', 1, '', 'same')).rejects.toThrow('Ключ');
  expect(calls).toHaveLength(0);
  expect(other.list()).toEqual([]);
  check.resolve();
  const [a, b, c] = await Promise.all([first, duplicate, concurrent]);
  connection.close();
  expect(a).toEqual(c);
  expect(a).toEqual(b);
  expect(checks).toEqual([['claude', 'opus', 'high']]);
  expect(sessions.children(1)).toHaveLength(1);
  expect(calls).toHaveLength(1);
  expect(calls[0].options.reasoning).toBe('high');
  expect(other.list()).toEqual([{id:a.task, name:'задача'}]);
  calls[0].finish(true);
  await Bun.sleep(0);
  db.close();
});

test('отказ проверки reasoning не оставляет сессию, папку или занятый ключ', async () => {
  const { live, sessions, db, folder, calls } = setup(undefined, async (_, __, reasoning) => {
    if (reasoning === 'bad') throw new Error('Недоступный reasoning');
  });
  setSpecialistModel(folder, { harness:'claude', model:'opus', reasoning:'bad' });
  const rejected = live.run('start', 0, 'задача', 'retry');
  await expect(rejected).rejects.toBeInstanceOf(LiveStartRejected);
  await expect(rejected).rejects.toThrow('Недоступный reasoning');
  expect(calls).toHaveLength(0);
  expect(sessions.children(1)).toHaveLength(0);
  expect(readdirSync(folder).filter(name => name.startsWith('live-'))).toEqual([]);
  setSpecialistModel(folder, { harness:'claude', model:'opus', reasoning:'high' });
  await new LiveTasks(sessions, db).run('start', 0, 'задача', 'retry');
  expect(calls).toHaveLength(1);
  calls[0].finish(true);
  await Bun.sleep(0);
  db.close();
});

test('поручение в существующий тред не уходит Worker или в служебную папку, повтор не запускает второй ход', async () => {
  const {db,sessions,folder,calls} = setup();
  const chat = new LiveChat(sessions, db);
  const settings = {folder, harness:'claude' as const, model:'default', reasoning:null, parentId:1};
  const target = await sessions.create(settings);
  const worker = await sessions.create({...settings,parentId:target.id});
  const internal = await sessions.create({...settings,folder:join(folder,'.secretary')});
  expect(chat.threads().map(row=>row.id).sort()).toEqual([1,target.id]);
  for (const id of [worker.id,internal.id,999]) expect(()=>chat.send('Нет','bad',id)).toThrow();
  for (let i=0;i<2;i++) chat.send('Привет','same',target.id);
  expect(calls).toHaveLength(1);
  expect(calls[0].options.folder).toBe(folder);
  expect(target.queue.length).toBe(0);
  calls[0].finish(true);
  await Bun.sleep(0);
  db.close();
});

function hitLimit(call: { options: TurnOptions; finish(ok: boolean): void }) {
  const error = { codexErrorInfo: 'usageLimitExceeded', resetsAt: Math.floor(Date.now() / 1000) + 3600 };
  call.options.onEvent({method:'error', params:{willRetry:false, error}});
  call.finish(false);
}

test('отмена удаляет продолжения Specialist и Worker до перезапуска посреди остановки', async () => {
  const { db, live, sessions, calls, folder } = setup();
  const { task } = await live.run('start', 0, 'проверка', 'a');
  const worker = await sessions.create({folder, harness:'claude', model:'opus', reasoning:null, parentId:task});
  worker.send('часть');
  hitLimit(calls[1]);
  await Bun.sleep(0);
  hitLimit(calls[0]);
  await Bun.sleep(0);
  expect(sessions.schedules.list([task, worker.id])).toEqual([]);
  // Older versions could leave both continuations scheduled after ACK.
  for (const id of [task,worker.id])
    db.run("INSERT INTO schedules(session_id,text,next_run) VALUES (?, 'продолжение', ?)",[id,Date.now()+3600000]);
  expect(sessions.schedules.list([task, worker.id])).toHaveLength(2);
  // Worker reported to the busy Specialist, so its next turn is already running.
  expect(sessions.get(task).info.status).toBe('running');
  await live.run('cancel', task, '', 'c');
  calls.find(call => call.options.mcpRole === 'secretary')!.finish(true);
  await Bun.sleep(0);
  db.close();

  const next = setup(folder);
  expect(next.sessions.schedules.list([task, worker.id])).toEqual([]);
  expect(() => next.sessions.schedules.add(worker.id, 'повтор', '* * * * *', undefined)).toThrow('отменено');
  // Simulate a stale schedule left by the previous version.
  next.db.run("INSERT INTO schedules(session_id, text, next_run) VALUES (?, 'повтор', 1)", [worker.id]);
  next.sessions.resumePending();
  next.sessions.schedules.tick(Date.now() + 7200_000);
  expect(next.calls).toHaveLength(0);
  expect(next.sessions.schedules.list([worker.id])).toEqual([]);
  expect(await next.live.run('status', task, '', '')).toEqual({task, status:'cancelled'});
  next.db.close();
});

test('отмена из события лимита опережает создание расписания и отчёт Worker', async () => {
  const { db, live, sessions, calls, folder } = setup();
  const { task } = await live.run('start', 0, 'задача', 'a');
  const worker = await sessions.create({folder, harness:'claude', model:'opus', reasoning:null, parentId:task});
  let cancel: ReturnType<LiveTasks['run']> | undefined;
  worker.onEvent(event => {
    if (event.type === 'usage_limit') cancel = live.run('cancel', task, '', 'c');
  });
  worker.send('часть');
  hitLimit(calls[1]);
  await Bun.sleep(0);
  expect(await cancel).toMatchObject({task, status:'cancelling'});
  calls[0].finish(false);
  await Bun.sleep(0);
  expect(sessions.schedules.list([task, worker.id])).toEqual([]);
  expect(calls).toHaveLength(2);
  db.close();
});

test('отмена между двумя срабатываниями одного tick сохраняет чужое расписание', async () => {
  const { db, live, sessions, calls } = setup();
  const {task} = await live.run('start', 0, 'задача', 'a');
  const at = new Date(Date.now() + 60000).toISOString();
  sessions.schedules.add(1, 'другое', undefined, at);
  sessions.schedules.add(task, 'продолжение', undefined, at);
  let cancel: ReturnType<LiveTasks['run']> | undefined;
  sessions.get(1).onEvent(event => {
    if (event.type === 'user') cancel = live.run('cancel', task, '', 'c');
  });
  sessions.schedules.tick(Date.parse(at));
  expect(await cancel).toMatchObject({task, status:'cancelling'});
  expect(calls[1].text).toContain('другое');
  calls[0].finish(false);
  calls[1].finish(true);
  await Bun.sleep(0);
  expect(calls).toHaveLength(2);
  db.close();
});

test('поздняя отмена сохраняет ответ и её повтор не останавливает уточнение', async () => {
  const { db, live, calls } = setup();
  const {task} = await live.run('start', 0, 'проверка', 'a');
  calls[0].options.onEvent({type:'result', result:'готово'});
  calls[0].finish(true);
  await Bun.sleep(0);
  calls[1].finish(true);
  await Bun.sleep(0);
  const reported = {task, status:'reported', result:'готово'};
  expect(await live.run('cancel', task, '', 'c')).toEqual(reported);
  expect(await live.run('status', task, '', '')).toEqual(reported);
  expect(live.list().map(row => row.id)).toEqual([task]);
  await live.run('followup', task, 'ещё', 'b');
  await live.run('cancel', task, '', 'c');
  expect(calls[2].options.stop.aborted).toBe(false);
  calls[2].finish(true);
  await Bun.sleep(0);
  db.close();
});

test('сбой уведомления после создания не считается отказом до запуска', async () => {
  const error = new Error('Сбой публикации списка');
  const { db, live, sessions } = setup(undefined, undefined, () => { throw error; });
  await expect(live.run('start', 0, 'задача', 'start')).rejects.toBe(error);
  const [created] = sessions.children(1);
  expect(statSync(created.info.folder).isDirectory()).toBe(true);
  db.close();
});

test.each(['schedule','worker','worker-schedule'])('ответ Specialist не завершает фоновое поручение: %s', async mode => {
  const {db,live,sessions,calls,folder} = setup();
  const {task} = await live.run('start',0,'проверка','a');
  const worker = await sessions.create({folder,harness:'claude',model:'opus',reasoning:null,parentId:task});
  if (mode === 'worker') worker.send('часть');
  else sessions.schedules.add(mode === 'schedule' ? task : worker.id,'продолжить','* * * * *',undefined);
  calls[0].options.onEvent({type:'result',result:'Принято'});
  calls[0].finish(true);
  await Bun.sleep(0);
  expect(sessions.get(task).info.status).toBe('idle');
  expect((await live.run('status',task,'','')).status).toBe(mode === 'worker' ? 'running' : 'queued');
  await live.run('cancel',task,'','c');
  expect(sessions.schedules.list([task,worker.id])).toHaveLength(0);
  if (mode === 'worker') {
    expect(calls[1].options.stop.aborted).toBe(true);
    calls[1].finish(false);
  }
  calls.at(-1)!.finish(true);
  await Bun.sleep(0);
  const count = calls.length;
  sessions.schedules.tick(Date.now()+120000);
  expect(calls).toHaveLength(count);
  expect((await live.run('status',task,'','')).status).toBe('cancelled');
  db.close();
});

test('отмена во время проверки модели не позволяет создать запоздалый Worker', async () => {
  const gate = Promise.withResolvers<void>();
  let block = false;
  const entered = Promise.withResolvers<void>();
  const {db,live,sessions,calls,folder} = setup(undefined, async () => {
    if (block) { entered.resolve(); await gate.promise; }
  });
  const {task} = await live.run('start',0,'проверка','a');
  block = true;
  const pending = sessions.create({folder,harness:'claude',model:'opus',reasoning:'high',parentId:task});
  await entered.promise;
  calls[0].options.onEvent({type:'result',result:'Принято'});
  calls[0].finish(true);
  await Bun.sleep(0);
  expect(sessions.get(task).info.status).toBe('idle');
  await live.run('cancel',task,'','c');
  gate.resolve();
  await expect(pending).rejects.toThrow('Поручение отменено');
  expect(sessions.children(task)).toHaveLength(0);
  calls[1].finish(true);
  await Bun.sleep(0);
  db.close();
});

test('запоздалое поручение не запускает существующего Worker после отмены дерева', async () => {
  const {db,live,sessions,calls,folder} = setup();
  const {task} = await live.run('start',0,'проверка','a');
  const worker = await sessions.create({folder,harness:'claude',model:'opus',reasoning:null,parentId:task});
  await live.run('cancel',task,'','c');
  expect(()=>worker.send('запоздалая задача')).toThrow('Поручение отменено');
  expect(worker.queue.length).toBe(0);
  expect(calls).toHaveLength(1);
  calls[0].finish(false);
  await Bun.sleep(0);
  db.close();
});

test('ответ относится только к принятому запросу, даже при одинаковом тексте', async () => {
  const {live, sessions, calls, db} = setup();
  const {task} = await live.run('start', 0, 'проверь', 'a');
  calls[0].options.onEvent({type:'result', result:'Блокер: нет доступа'});
  calls[0].finish(true);
  await Bun.sleep(0);
  expect(await live.run('status', task, '', '')).toEqual({task,status:'blocked',result:'Блокер: нет доступа'});
  sessions.get(task).send('проверь');
  calls.at(-1)!.options.onEvent({type:'result', result:'готово'});
  calls.at(-1)!.finish(true);
  await Bun.sleep(0);
  expect(await live.run('status', task, '', '')).toEqual({task,status:'idle'});
  db.close();
});

for (const status of ['cancelled','delivery_uncertain'] as const)
  test('уточнение без доставки не наследует предыдущий ответ: ' + status, async () => {
    const {live, sessions, calls, db} = setup();
    const {task} = await live.run('start', 0, 'проверь', 'a');
    await live.run('followup', task, 'проверь', 'b');
    const queue = sessions.get(task).queue;
    queue.drop(queue.peek(), status);
    calls[0].options.onEvent({type:'result', result:'готово'});
    calls[0].finish(true);
    await Bun.sleep(0);
    expect(await live.run('status', task, '', '')).toEqual({task,status});
    db.close();
  });

for (const state of ['cancelled','delivery_uncertain'] as const)
  test('отмена дерева после потери уточнения: ' + state, async () => {
    const {db,live,sessions,calls,folder} = setup();
    const {task} = await live.run('start',0,'проверка','a');
    const worker = await sessions.create({folder,harness:'claude',model:'opus',reasoning:null,parentId:task});
    worker.send('часть');
    await live.run('followup',task,'поправка','b');
    const queue = sessions.get(task).queue;
    queue.drop(queue.peek(),state);
    calls[0].finish(true);
    await Bun.sleep(0);
    const before = await live.run('status',task,'','');
    const stopping = await live.run('cancel',task,'','stop');
    expect(calls[1].options.stop.aborted).toBe(true);
    expect(before.status).toBe('running');
    expect(stopping.status).toBe('cancelling');
    calls[1].finish(false);
    await Bun.sleep(0);
    expect(await live.run('cancel',task,'','stop')).toEqual({task,status:'cancelled'});
    db.close();
  });

test('комментарий Codex виден во время работы, но не становится итогом',async()=>{
  const {live,calls,db} = setup();
  const {task} = await live.run('start',0,'проверка','a');
  const text = 'Ошибка промежуточного шага';
  calls[0].options.onEvent({method:'item/completed',params:{item:{type:'agentMessage',phase:'commentary',text}}});
  expect(await live.run('status',task,'','')).toEqual({task,status:'running',progress:text});
  calls[0].finish(true);
  await Bun.sleep(0);
  expect(await live.run('status',task,'','')).toEqual({task,status:'idle'});
  db.close();
});

test('Отправка адаптеру не равна принятию голосового поручения',async()=>{
  const {live,calls}=setup(undefined,undefined,undefined,false);
  const initial=await live.run('start',0,'проверить сумму','waiting');
  expect(initial.status).toBe('queued');
  expect((await live.run('status',initial.task,'','')).status).toBe('queued');
  calls[0].options.onAccepted();
  expect((await live.run('status',initial.task,'','')).status).toBe('running');
  calls[0].finish(true);
});

test('обрывок не доходит до исполнителя и не создаёт квитанцию даже через прямой вызов',async()=>{
  const {live,db,calls}=setup();
  try {
    for (const text of ['Поручи.', 'Секретарь, поручи проверить статус', 'Поручи найти в истории']){
      await expect(live.run('start',0,text,'confirmed:partial')).rejects.toThrow();
    }
    expect(calls).toHaveLength(0);
    expect(live.list()).toHaveLength(0);
    expect(db.query('SELECT count(*) AS n FROM live_task_requests').get()).toEqual({n:0});
  } finally {db.close();}
});
