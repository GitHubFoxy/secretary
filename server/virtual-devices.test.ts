import { expect, test } from 'bun:test';
import { VirtualDevices, VirtualRoom, type Action } from './virtual-devices';

function setup(allowed: Action[] = ['video', 'cool']) {
  const room = new VirtualRoom();
  const controller = new AbortController();
  const devices = new VirtualDevices(allowed, room);
  const run = (plan: Action[], authorized = () => true) =>
    devices.run(plan, controller.signal, authorized);
  return { room, controller, run };
}

test('LG продолжает активное видео, CLI включает охлаждение, ответ не содержит данных видео', async () => {
  const { room, run } = setup();
  room.helium = { active: true, id: 'secret-id', seconds: 123.75, capturedAt: Date.now() };
  const result = await run(['cool', 'video']);
  expect(room.lg).toEqual({ id: 'secret-id', seconds: 123.75, playing: true });
  expect(room.cooling).toBe(true);
  expect(result).toBe('Имитация. Кондиционер — охлаждение подтверждено. LG — воспроизведение с позиции Helium подтверждено.');
});

test('недопустимый план целиком отклоняется до доступа к комнате', async () => {
  const allowed: Action[] = ['cool'];
  const { room, run } = setup(allowed);
  allowed.push('video');
  let checks = 0;
  for (const plan of [null, 'cool', [], ['cool', 'video'], ['cool', 'cool'], ['cool', 'exec'],
    ['cool', { command: 'secret' }], ['cool', ,], ['cool', 'video', 'cool']]) {
    expect(await run(plan as Action[], () => { checks++; return true; })).toContain('Имитация не запущена');
  }
  expect(checks).toBe(0);
  expect(room.cooling).toBe(false);
  expect(room.lg).toBeNull();
});

test('отмена и отказ в правах до чтения не обращаются к устройствам', async () => {
  const { room, run, controller } = setup();
  let reads = 0;
  room.readHelium = () => { reads++; return null; };
  expect(await run(['video', 'cool'], () => false)).toContain('нет разрешения');
  expect(await run(['video', 'cool'], () => { throw Error('secret'); })).not.toContain('secret');
  controller.abort();
  expect(await run(['video', 'cool'])).toContain('отменено');
  expect(reads).toBe(0);
  expect(room.cooling).toBe(false);
});

test('отзыв прав после чтения блокирует обе записи', async () => {
  const { room, run } = setup();
  let granted = true;
  const pending = run(['video', 'cool'], () => granted);
  granted = false;
  expect(await pending).toBe('Имитация. LG — нет разрешения. Кондиционер — нет разрешения.');
  expect(room.lg).toBeNull();
  expect(room.cooling).toBe(false);
});

for (const slow of ['video', 'cool'] as const) {
  test('медленное действие отменяется, второе уже выполнено — ' + slow, async () => {
    const { room, run, controller } = setup();
    room.delayMs[slow] = 60_000;
    const pending = run([slow, slow === 'video' ? 'cool' : 'video']);
    await Promise.resolve();
    controller.abort('secret');
    const result = await pending;
    expect(result).toContain('отменено');
    expect(result).toContain('подтверждено');
    expect(result).not.toContain('secret');
    expect(room.cooling).toBe(slow === 'video');
    expect(!!room.lg).toBe(slow === 'cool');
  });
}

test('Helium без свежего активного видео и корректной позиции не запускает LG', async () => {
  const { room, run } = setup();
  const snapshot = { id: 'synthetic', seconds: 0, active: true, capturedAt: Date.now() };
  for (const change of [null, { active: false }, { id: ' ' }, { seconds: -1 }, { seconds: NaN },
    { seconds: Infinity }, { capturedAt: Date.now() - 6000 }, { capturedAt: Date.now() + 6000 }]) {
    room.helium = change && { ...snapshot, ...change };
    expect(await run(['video'])).toContain('нет свежих данных');
    expect(room.lg).toBeNull();
  }
  room.helium = snapshot;
  await run(['video']);
  expect(room.lg?.seconds).toBe(0);
});

test('другой ролик, другая позиция или пауза не подтверждают воспроизведение', async () => {
  const { room, run } = setup();
  for (const mismatch of [{ id: 'other' }, { seconds: 0 }, { playing: false }]) {
    room.play = ({ id, seconds }) => { room.lg = { id, seconds, playing: true, ...mismatch }; };
    expect(await run(['video'])).toContain('воспроизведение не подтверждено');
  }
});

test('положительный ответ команды без подтверждения статуса не считается успехом', async () => {
  const { room, run } = setup();
  room.cli = op => op === 'cool' ? 'cool' : 'off';
  expect(await run(['cool'])).toContain('охлаждение не подтверждено');
});

test('сбой одного адаптера не прерывает второй и не раскрывает ошибку', async () => {
  const { room, run } = setup();
  room.readHelium = () => { throw Error('secret'); };
  expect(await run(['video', 'cool'])).toBe('Имитация. LG — результат не подтверждён. Кондиционер — охлаждение подтверждено.');
  expect(room.cooling).toBe(true);
});

test('изменение плана после запуска не добавляет действие', async () => {
  const { room, run } = setup();
  const plan: Action[] = ['video'];
  const pending = run(plan);
  plan.push('cool');
  await pending;
  expect(room.lg?.playing).toBe(true);
  expect(room.cooling).toBe(false);
});

test('без тестовой комнаты доступны оба действия по публичному контракту', async () => {
  const devices = new VirtualDevices(['video', 'cool']);
  const result = await devices.run(['video', 'cool'], new AbortController().signal, () => true);
  expect(result).toContain('Имитация');
  expect(result).toContain('воспроизведение с позиции Helium подтверждено');
  expect(result).toContain('охлаждение подтверждено');
});

test('Смена видео или перемотка до отправки не запускает LG',async()=>{
  for (const change of [{id:'another'},{seconds:90},{active:false}]) {
    const {room,run}=setup();
    room.helium={id:'first',seconds:42,active:true,capturedAt:Date.now()};
    const result=run(['video']);
    Object.assign(room.helium,change);
    expect(await result).toContain('изменился');
    expect(room.lg).toBeNull();
  }
});
