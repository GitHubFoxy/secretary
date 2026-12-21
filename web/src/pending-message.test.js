import { test, expect } from 'bun:test';
import { queuedCaption, shouldShowActivity, shouldShowSendNow } from './pending-message.js';

test('обычное сообщение при ходе честно показывает, что ждёт конца ответа', () => {
  expect(queuedCaption(false)).toBe('После текущего ответа');
});

test('срочное сообщение идёт сразу и не получает дублирующую кнопку', () => {
  expect(queuedCaption(true)).toBe('Отправляется…');
  expect(shouldShowSendNow({urgent:true})).toBe(false);
});

test('кнопка «Отправить сейчас» доступна сразу, без таймера, но не для отправляемого сообщения', () => {
  expect(shouldShowSendNow({urgent:false})).toBe(true);
  expect(shouldShowSendNow({urgent:false, delivering:true})).toBe(false);
  expect(queuedCaption(false, true)).toBe('Отправляется…');
});

test('общий индикатор хода не дублирует ожидающее сообщение', () => {
  expect(shouldShowActivity({ sessionStatus: 'running', live: false, pendingCount: 1 })).toBe(false);
  expect(shouldShowActivity({ sessionStatus: 'idle', live: false, pendingCount: 1 })).toBe(false);
  expect(shouldShowActivity({ sessionStatus: 'running', live: false, pendingCount: 0 })).toBe(true);
  expect(shouldShowActivity({ sessionStatus: 'running', live: true, pendingCount: 0 })).toBe(false);
  expect(shouldShowActivity({ sessionStatus: 'idle', live: false, pendingCount: 0 })).toBe(false);
});

test('обычное ожидающее сообщение можно отправить сразу', () => {
  expect(shouldShowSendNow({urgent:false, delivering:false})).toBe(true);
});
