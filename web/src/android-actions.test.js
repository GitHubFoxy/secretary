import {test, expect} from 'bun:test';
import {androidActions, parseAndroid} from './android-actions';

test('Только полная команда с явной целью', () => {
  expect(parseAndroid('Открой Ютуб.')).toEqual({action:'open', target:'youtube'});
  expect(parseAndroid('Свайп вниз в Telegram')).toEqual({action:'swipe_down', target:'telegram'});
  expect(parseAndroid('прокрути вверх в YouTube')).toEqual({action:'scroll_up', target:'youtube'});
  for (const text of ['не открой Telegram','открой Telegram и напиши', 'напиши жене', 'свайп вверх','открой настройки'])
    expect(parseAndroid(text)).toBeUndefined();
});

test('Голос и текст используют одно действие только после ручного включения', async () => {
  const commands = [], executed = [];
  const plugin = {
    enable:async () => ({installed:['telegram']}), disable:async () => {},
    execute:async args => { executed.push(args); return {status:'verified'}; },
  };
  const enabled = Promise.withResolvers();
  const client = androidActions(plugin, async cmd => { commands.push(cmd); return {}; }, enabled.resolve);
  expect(client.handle('/android on', true)).toBe(false);
  expect(client.handle('открой Telegram')).toBe(false);
  client.handle('/android on');
  await enabled.promise;
  expect(client.handle('открой Telegram')).toBe(true);
  expect(client.handle('Открой телеграм.', true)).toBe(true);
  expect(commands[1]).toEqual(commands[2]);
  expect(commands[1].type).toBe('androidRun');
  const event = {...commands[1].args, id:'1', expires:Date.now()+5000};
  await client.receive({...event, expires:0});
  await client.receive(event);
  client.reset();
  await client.receive(event);
  expect(executed).toEqual([commands[1].args]);
  expect(commands.slice(3).map(c => c.status)).toEqual(['blocked','verified','blocked']);
});

const event = {id:'gesture', action:'scroll_down', target:'youtube'};
async function device(execute, request = async () => ({})) {
  const replies = [];
  let ready;
  const client = androidActions({
    enable:async () => ({installed:['youtube']}), disable:async () => {}, execute,
  }, cmd => {
    if (cmd.type === 'androidReply') replies.push(cmd.status);
    return request(cmd);
  }, status => { if (status.startsWith('Действия включены')) ready(); });
  async function connect() {
    const enabled = Promise.withResolvers();
    ready = enabled.resolve;
    client.handle('/android on');
    await enabled.promise;
  }
  await connect();
  return {client, connect, replies, frame:{...event, expires:Date.now()+5000}};
}

test('Конкурентные копии ждут один жест, смена параметров не получает его подтверждение', async () => {
  const gesture = Promise.withResolvers();
  let count = 0;
  const {client, replies, frame} = await device(() => { count++; return gesture.promise; });
  const first = client.receive(frame);
  const duplicate = client.receive({...frame});
  gesture.resolve({status:'verified'});
  await Promise.all([first, duplicate]);
  for (const change of [{target:'telegram'}, {action:'open'}, {expires:frame.expires+1}])
    await client.receive({...frame, ...change});
  await client.receive(frame);
  expect(count).toBe(1);
  expect(replies).toEqual(['verified','verified','blocked','blocked','blocked','verified']);
});

for (const status of ['verified', 'unverified']) test(`Потеря ответа при ${status} не приводит к новому жесту`, async () => {
  let count = 0, lost = true;
  const {client, replies, frame} = await device(async () => {
    count++;
    if (status === 'verified') return {status};
    throw new Error('Нет ответа плагина');
  }, async cmd => {
    if (cmd.type === 'androidReply' && lost) { lost = false; throw new Error('Нет ответа Host'); }
  });
  await client.receive(frame);
  await client.receive(frame);
  expect(count).toBe(1);
  expect(replies).toEqual([status,status]);
});

test('После реконнекта старый id не выполняется и поздний ответ не уходит в новый сокет', async () => {
  const gesture = Promise.withResolvers();
  let count = 0;
  const {client, replies, frame, connect} = await device(() => { count++; return gesture.promise; });
  const first = client.receive(frame);
  client.reset();
  await connect();
  gesture.resolve({status:'verified'});
  await first;
  await client.receive(frame);
  await client.receive({...frame, id:'next'});
  expect(count).toBe(2);
  expect(replies).toEqual(['blocked','verified']);
});

test('Потеря ответа androidRun оставляет неизвестный исход без автоматического повтора', async () => {
  const commands = [];
  const enabled = Promise.withResolvers(), outcome = Promise.withResolvers();
  const client = androidActions({
    enable:async () => ({installed:['youtube']}), disable:async () => {},
  }, async cmd => {
    commands.push(cmd.type);
    if (cmd.type === 'androidRun') throw Object.assign(new Error('timeout'), {uncertain:true});
  }, status => {
    if (status.startsWith('Действия включены')) enabled.resolve();
    else outcome.resolve(status);
  });
  client.handle('/android on');
  await enabled.promise;
  expect(client.handle('Прокрути вниз в YouTube', true)).toBe(true);
  expect(await outcome.promise).toContain('Результат неизвестен, не повторяйте');
  expect(commands).toEqual(['androidState', 'androidRun']);
});
