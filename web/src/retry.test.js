import { expect, test } from 'bun:test';
import { harnessCaption, localTime, retryCaption } from './retry.js';
import { splitQueue } from './pending-message.js';

const retry = {attempts:1, automatic:true, kind:'rate', retryAt:10000, expiresAt:20000};
const item = {id:5, clientMessageId:'m', text:'текст', retrying:true, retry};
const waiting = items => splitQueue(items, 'idle').waiting;

test('ожидание запуска остаётся в очереди с отменой и без повторной отправки', () => {
  const [row] = waiting([item]);
  expect(row.launchRetry).toEqual(retry);
  expect(row.cancellable).toBe(true);
  expect(row.sendNow).toBe(false);
  for (const flags of [{delivering:true}, {uncertain:true}]) {
    expect(waiting([{...item, ...flags}])[0]?.cancellable).toBeFalsy();
  }
});

test('ожидающий отчёт сохраняет отмену по id сообщения', () => {
  const [row] = waiting([{...item, clientMessageId:null, report:{id:7}}]);
  expect(row.id).toBe(5);
  expect(row.cancellable).toBe(true);
  expect(row.sendNow).toBe(false);
});

test('нижняя граница не обещает запуск за пределами срока', () => {
  expect(retryCaption(retry, 0)).toContain('Не раньше ' + localTime(10000));
  expect(retryCaption(retry, 21000)).toContain('Срок ожидания истёк');
  expect(retryCaption({...retry, retryAt:30000}, 0)).toContain('не укладывается');
  expect(retryCaption({...retry, automatic:false}, 0)).toContain('Автоповтор остановлен');
  expect(localTime(null)).toBe('');
});

test('повтор принятого хода показывает только известные данные', () => {
  expect(harnessCaption({attempt:2, retryAt:10000})).toContain('№2 · ориентир ' + localTime(10000));
  expect(harnessCaption({attempt:null, retryAt:null})).toBe('Повтор внутри текущего хода · время неизвестно');
});
