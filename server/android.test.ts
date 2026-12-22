import { expect, test } from 'bun:test';
import { AndroidActions } from './android';
import { testChat } from './test-fixtures/android-chat';

test('Действие привязано к одному сокету и одноразовому id', async () => {
  const actions = new AndroidActions();
  const args = {target:'telegram', action:'open'};
  const sent:any[] = [];
  const phone = (event:object) => sent.push(event);
  const other = () => {};
  expect(() => actions.run(args)).toThrow();
  actions.register(phone, ['telegram','settings']);
  expect(() => actions.run({...args, target:'settings'})).toThrow();
  expect(() => actions.run({...args, url:'file:///'})).toThrow();
  expect(() => actions.run({...args, action:'tap'})).toThrow();
  expect(() => actions.run(args, other)).toThrow();
  actions.register(other, []);
  expect(() => actions.run(args)).toThrow();
  const result = actions.run(args, phone);
  actions.reply(other, sent[0].id, 'verified');
  actions.reply(phone, 'wrong', 'verified');
  expect(() => actions.run(args, phone)).toThrow();
  actions.reply(phone, sent[0].id, 'blocked');
  expect(await result).toMatchObject({status:'blocked'});
  const next = actions.run(args, phone);
  actions.reply(phone, sent[0].id, 'verified');
  actions.remove(phone);
  expect(await next).toMatchObject({status:'disconnected'});
  expect(sent).toHaveLength(2);
});

test('«Напиши жене» — только в тестовом чате после выбора и отдельного подтверждения', () => {
  const chat = testChat();
  const request = 'напиши жене, буду к семи';
  expect(chat.say(request)).toContain('или');
  chat.say('подтверждаю');
  expect(chat.inbox).toEqual([]);
  chat.say(request);
  chat.say('Мира Тест');
  chat.say('отмена');
  chat.say('подтверждаю');
  chat.say(request);
  expect(chat.say('Лина Пример')).toContain('«буду к семи» → Лина Пример');
  testChat().say('подтверждаю');
  expect(chat.inbox).toEqual([]);
  chat.say('подтверждаю');
  chat.say('подтверждаю');
  expect(chat.inbox).toEqual([{recipient:'Лина Пример', text:'буду к семи'}]);
});
