import { expect, test, jest } from 'bun:test';
import { transientError } from './transient-error.js';

test('повтор той же ошибки продлевает показ, сброс отменяет таймер', () => {
  jest.useFakeTimers();
  try {
    const shown = [];
    const show = transientError(value => shown.push(value));
    show('ошибка');
    jest.advanceTimersByTime(4000);
    show('ошибка');
    jest.advanceTimersByTime(1000);
    expect(shown.at(-1)).toBe('ошибка');
    jest.advanceTimersByTime(4000);
    expect(shown.at(-1)).toBe('');
    show('запись');
    show();
    jest.advanceTimersByTime(5000);
    expect(shown.slice(3)).toEqual(['запись', '']);
  } finally { jest.useRealTimers(); }
});

test('ответ старого запроса не всплывает после возврата в чат или нового успеха', () => {
  const shown = [];
  const show = transientError(value => shown.push(value));
  const first = show.pending();
  show();
  first('поздно');
  const second = show.pending();
  show.pending()();
  second('поздно');
  expect(shown).toEqual(['', '']);
});
