import { expect, test } from 'bun:test';
import { taskFixture } from './test-fixtures/task-fixture';

const setup = taskFixture();

for (const delivery of ['user','cancelled','delivery_uncertain'] as const)
  test('отчёт звонка до и после доставки: ' + delivery, async () => {
    const {db,sessions,calls} = setup();
    const parent = sessions.get(1);
    const target = Object.assign(() => {}, {signal:new AbortController().signal});
    parent.send('проверь', [], false, true, target, [], crypto.randomUUID(), crypto.randomUUID());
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
