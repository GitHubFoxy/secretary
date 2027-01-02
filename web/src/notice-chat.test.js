import {expect, test} from 'bun:test';
import {noticeChatId} from './notice-chat.js';

test('переход только по номеру чата в полном уведомлении', () => {
  const line = id => 'Поручение №8. Исполнитель достиг лимита. Автоповторы остановлены. Подробности в чате №'+id+'.';
  expect(noticeChatId(line(77))).toBe(77);
  for (const invalid of ['0','01','-1','9007199254740992','1?send=1','https://example.org','2#retry'])
    expect(noticeChatId(line(invalid))).toBeUndefined();
  for (const other of [null,'Чат №8',line(77)+' ещё','Цитата: '+line(77)])
    expect(noticeChatId(other)).toBeUndefined();
});
