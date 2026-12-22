import { AndroidActions } from '../../server/android.ts';
import {test, expect} from 'bun:test';
import {parseAndroid} from '../../server/android-command.js';
import {androidActions} from './android-actions';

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
    addListener:async () => ({remove() {}}),
    enable:async ({token} = {}) => ({token, installed:['telegram']}), disable:async () => {},
    execute:async args => { executed.push({action:args.action, target:args.target}); return {status:'verified'}; },
  };
  const enabled = Promise.withResolvers();
  const client = androidActions(plugin, async cmd => { commands.push(cmd); return {}; }, enabled.resolve);
  expect(client.handle('/android on', true)).toBe(false);
  expect(client.handle('открой Telegram')).toBe(false);
  client.handle('/android on');
  await enabled.promise;
  expect(client.handle('открой Telegram')).toBe(true);
  expect(client.handle('Открой телеграм.', true)).toBe(true);
  const runs = commands.filter(c => c.type === 'androidRun');
  expect(runs).toHaveLength(2);
  expect(runs[0]).toEqual(runs[1]);
  const event = {...runs[0].args, id:'1', expires:Date.now()+5000};
  await client.receive({...event, expires:0});
  await client.receive(event);
  client.reset();
  await client.receive(event);
  expect(executed).toEqual([runs[0].args]);
  expect(commands.filter(c => c.type === 'androidReply').map(c => c.status)).toEqual(['blocked','verified','blocked']);
});

function phone() {
  const host = new AndroidActions(), send = () => {}, replies = [];
  const dialog = Promise.withResolvers(), gesture = Promise.withResolvers();
  const opened = Promise.withResolvers();
  let revoke, token, calls = 0, status;
  const plugin = {
    addListener:async (_, listener) => { revoke = listener; return {remove() {}}; },
    disable:async () => {},
    enable:async options => {
      token = options?.token;
      if (++calls === 2) {
        opened.resolve(token);
        return dialog.promise;
      }
      return {token, installed:['telegram']};
    },
    execute:() => gesture.promise,
  };
  const client = androidActions(plugin, async cmd => {
    if (cmd.type === 'androidState') host.register(send, cmd.installed);
    if (cmd.type === 'androidReply') replies.push(cmd);
  }, message => status.resolve(message));
  return {client, dialog, gesture, replies, opened,
    get status() { return status.promise; },
    get revoke() { const previous = token; return () => revoke?.({token:previous}); },
    devices:() => host.run({action:'capabilities'}).devices,
    on() { status = Promise.withResolvers(); client.handle('/android on'); return status.promise; },
  };
}

test('повторное включение снимает регистрацию до ответа, отмена её не возвращает', async () => {
  const p = phone();
  await p.on();
  expect(p.devices()).toBe(1);
  p.on();
  await p.opened.promise;
  const during = p.devices();
  p.dialog.reject(new Error('Отменено'));
  await p.status;
  expect([during,p.devices()]).toEqual([0,0]);
});

test('отключение службы снимает регистрацию MCP и выключает быстрые команды', async () => {
  const p = phone();
  await p.on();
  p.revoke();
  expect(p.devices()).toBe(0);
  expect(p.client.handle('Открой Telegram')).toBe(false);
});

test('ответ старого жеста не попадает в новое соединение', async () => {
  const p = phone();
  await p.on();
  const reply = p.client.receive({id:'old', expires:Date.now()+5000});
  p.client.reset();
  p.gesture.resolve({status:'verified'});
  await reply;
  expect(p.replies).toEqual([]);
});

test('после реконнекта старый диалог и отзыв не меняют новое согласие', async () => {
  const p = phone();
  await p.on();
  p.on();
  const token = await p.opened.promise;
  const lateRevoke = p.revoke;
  p.client.reset();
  p.dialog.resolve({token, installed:['telegram']});
  await p.dialog.promise;
  expect(p.devices()).toBe(0);
  await p.on();
  lateRevoke();
  expect(p.devices()).toBe(1);
});
