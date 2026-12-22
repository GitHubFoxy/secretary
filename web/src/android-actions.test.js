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
