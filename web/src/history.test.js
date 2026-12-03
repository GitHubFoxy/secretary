import { expect, test } from 'bun:test';
import { mergeHistory, insertVoices, mergeApprovals, isNewLiveMessage } from './history.js';

const messages = (...ids) => ids.map(cursor => ({cursor, text:`сообщение ${cursor}`}));

test('при пересечении сохраняет открытую историю и добавляет пропущенные сообщения', () => {
  expect(mergeHistory(messages(1, 2, 3), messages(2, 3, 4), 3)).toEqual({messages:messages(1, 2, 3, 4), overlap:true});
});

test('после большого пропуска показывает новую страницу и сохраняет события, пришедшие во время запроса', () => {
  expect(mergeHistory(messages(1, 2, 8), messages(5, 6, 7), 2)).toEqual({messages:messages(5, 6, 7, 8), overlap:false});
});

test('голосовые сохраняют место при поступлении и подгрузке сообщений', () => {
  const voices = [{key:'v1', afterCursor:2}, {key:'v2', afterCursor:2}];
  expect(insertVoices(messages(1, 2, 3, 4), voices).map(m => m.key ?? m.cursor)).toEqual([1, 2, 'v1', 'v2', 3, 4]);
  expect(insertVoices(messages(3, 4), voices).map(m => m.key ?? m.cursor)).toEqual(['v1', 'v2', 3, 4]);
});


test('история связывает результат подтверждения с запросом по виду и id', () => {
  const history = [
    {kind:'secret', id:'1', reason:'ключ'},
    {kind:'sudo', id:'1', command:'whoami'},
    {kind:'secret', id:'1', status:'saved'},
    {kind:'skill', id:'2', name:'example'},
    {kind:'sudo', id:'1', status:'rejected'},
  ];
  expect(mergeApprovals(history)).toEqual([
    {kind:'secret', id:'1', reason:'ключ', status:'saved'},
    {kind:'sudo', id:'1', command:'whoami', status:'rejected'},
    {kind:'skill', id:'2', name:'example', status:undefined},
  ]);
});

test('первичная загрузка сохраняет live-события, пришедшие между двумя страницами', () => {
  expect(mergeHistory(messages(4, 5), messages(1, 2, 3, 4), undefined)).toEqual({messages:messages(1, 2, 3, 4, 5), overlap:false});
});

test('live-события без cursor добавляются к истории, а события с cursor дедуплицируются', () => {
  const history = [{kind:'agent', text:'ответ'}];
  expect(isNewLiveMessage(history, {kind:'secret', id:'request-id'})).toBe(true);
  expect(isNewLiveMessage([...history, {kind:'secret', id:'request-id', cursor:7}], {kind:'secret', id:'request-id', cursor:7})).toBe(false);
});

test('история показывает secret только после терминального результата', () => {
  const history = [
    {kind:'secret', id:'same', reason:'источник'},
    {kind:'secret', id:'same', status:'saved'},
    {kind:'secret', id:'other', reason:'другой'},
  ];
  expect(mergeApprovals(history)).toEqual([
    {kind:'secret', id:'same', reason:'источник', status:'saved'},
  ]);
  expect(mergeApprovals(history)[0]).toMatchObject({id:'same', status:'saved'});
});

test('secret остаётся скрытым между пустым snapshot и live result, включая reconnect со stale history', () => {
  const staleHistory = [{kind:'secret', id:'same', reason:'обновить ключ', cursor:4}];
  let history = staleHistory;

  expect(mergeApprovals(history)).toEqual([]);

  // Disconnect до live result: повторная загрузка старого запроса не делает его интерактивным.
  history = staleHistory.slice();
  expect(mergeApprovals(history)).toEqual([]);

  const result = {kind:'secret', id:'same', status:'saved', cursor:5};
  if (isNewLiveMessage(history, result)) history = [...history, result];
  expect(mergeApprovals(history)).toEqual([
    {kind:'secret', id:'same', reason:'обновить ключ', cursor:4, status:'saved'},
  ]);

  // Повторная загрузка и повторное live-сообщение не дублируют терминальный результат.
  const reloaded = [...staleHistory, result];
  expect(mergeApprovals(reloaded)).toEqual(mergeApprovals(history));
  expect(isNewLiveMessage(history, result)).toBe(false);
});
