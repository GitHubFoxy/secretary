import { join } from 'node:path';
import { openDatabase } from './database';
import { Sessions } from './sessions';
import type { Turn } from './harness';
import { expect, test } from 'bun:test';
import { taskFixture } from './test-fixtures/task-fixture';

const setup = taskFixture();

for (const delivery of ['user','cancelled','delivery_uncertain'] as const)
  test('отчёт звонка до и после доставки: ' + delivery, async () => {
    const {db,sessions,calls} = setup();
    const parent = sessions.get(1);
    const target = Object.assign(() => {}, {signal:new AbortController().signal});
    parent.send('проверь', [], { voice: true, speechTarget: target, inputFiles: [], clientMessageId: crypto.randomUUID(), callId: crypto.randomUUID() });
    const {taskId} = await sessions.callTasks.run({action:'start', message:'проверь'});
    const status = () => sessions.callTasks.run({action:'status', taskId});
    calls[1].options.onEvent({type:'result', result:'Блокер: нет доступа'});
    calls[1].finish(true);
    await Bun.sleep(0);
    expect(await status()).toEqual({taskId,status:'queued'});
    const batch = parent.queue.peek();
    if (delivery === 'user') parent.queue.accept(batch, () => {});
    else parent.queue.drop(batch, delivery);
    expect(await status()).toEqual({taskId,status:delivery === 'user' ? 'blocked' : delivery});
    db.close();
  });

for (const mode of ['звонок', 'восстановление', 'ошибка после приёма'])
  test('один актуальный отчёт после ручного повтора: ' + mode, async () => {
    const restart = mode === 'восстановление';
    const failed = mode === 'ошибка после приёма';
    let {db, folder} = setup();
    let attempts = 0;
    const turn: Turn = async options => {
      if (!options.secretary && ++attempts === 1) throw new Error('launch denied');
      options.onDispatching();
      options.onAccepted();
      if (options.secretary) return new Promise(() => {});
      if (failed) throw new Error('run failed');
      options.onEvent({type:'result', result:'Новый ответ'});
      return true;
    };
    function load() {
      const sessions = new Sessions(db, {
        turns:{claude:turn}, checkModel:async () => {}, onChange(){}, onEvent(){},
      });
      sessions.load(folder);
      return sessions;
    }
    const sessions = load();
    const parent = sessions.get(1);
    const target = Object.assign(() => {}, {signal:new AbortController().signal});
    parent.send('проверь', [], { voice: true, speechTarget: target, inputFiles: [], clientMessageId: crypto.randomUUID(), callId: crypto.randomUUID() });
    const {taskId} = await sessions.callTasks.run({action:'start', message:'проверь'});
    await Bun.sleep(0);
    const status = () => sessions.callTasks.run({action:'status', taskId});
    expect(await status()).toEqual({taskId,status:'interrupted'});
    const [pending] = sessions.get(taskId).queue.list();
    if (restart) {
      db.close();
      db = openDatabase(join(folder, 'test.sqlite'));
    }
    const active = restart ? load() : sessions;
    const child = active.get(taskId);
    child.sendQueued(pending.id);
    await Bun.sleep(0);
    expect(attempts).toBe(2);
    if (!restart) sessions.callTasks.report(child, pending.clientMessageId, 'Дубль');
    const recipient = active.get(1);
    const reports = [
      ...recipient.events().filter(e => e.type === 'user').map(e => e.message.content),
      ...recipient.queue.list().map(item => item.text),
    ].filter(text => text.startsWith('[report '));
    expect(reports).toEqual([expect.stringContaining(failed ? 'Ход упал' : 'Новый ответ')]);
    if (!restart) {
      parent.queue.accept(parent.queue.peek(), () => {});
      expect(await status()).toEqual({taskId,status:failed ? 'failed' : 'reported'});
    }
    db.close();
  });
