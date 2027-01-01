import { expect, test } from 'bun:test';
import { createSendOrder, uniqueMessages, deliveryRows, receiveMessage, mergeHistory, insertVoices, mergeApprovals, isNewLiveMessage } from './history.js';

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

test('secret активен только при наличии в pending snapshot и показывает терминальный статус', () => {
  const history = [
    {kind:'secret', id:'same', reason:'источник'},
    {kind:'secret', id:'same', status:'saved'},
    {kind:'secret', id:'other', reason:'другой'},
  ];
  expect(mergeApprovals(history)).toMatchObject([{kind:'secret', id:'same', status:'saved'}]);
  expect(mergeApprovals(history, [{id:'same', name:'KEY', reason:'тест'}])).toEqual([
    {kind:'secret', id:'same', reason:'источник', status:'saved'},
  ]);
  expect(mergeApprovals(history, [{id:'same', name:'KEY', reason:'тест'}])[0]).toMatchObject({id:'same', status:'saved'});
});

test('snapshot → result/reconnect не оживляет завершённую карточку', () => {
  const staleHistory = [{kind:'secret', id:'same', reason:'обновить ключ', cursor:4}];
  let history = staleHistory;

  const pending = [{id:'same', name:'KEY', reason:'обновить ключ'}];
  expect(mergeApprovals(history, pending)[0]).toMatchObject({kind:'secret', id:'same', status:undefined});

  const result = {kind:'secret', id:'same', status:'saved', cursor:5};
  if (isNewLiveMessage(history, result)) history = [...history, result];
  expect(mergeApprovals(history, [])[0]).toEqual(
    {kind:'secret', id:'same', reason:'обновить ключ', cursor:4, status:'saved'},
  );

  // Reconnect может вернуть старый запрос и новый результат вместе; форма остаётся закрытой.
  const reloaded = [...staleHistory, result];
  expect(mergeApprovals(reloaded, pending)).toEqual(mergeApprovals(history, []));
  expect(isNewLiveMessage(history, result)).toBe(false);
});

test('pending карточка принадлежит только выбранной Session и дедуплицируется по cursor', () => {
  const request = {kind:'secret', id:'request', name:'KEY', cursor:8};
  const selectedHistory = [request];
  const pending = [{id:'request', name:'KEY', sessionId:2}];
  expect(mergeApprovals(selectedHistory, pending)).toHaveLength(1);
  expect(mergeApprovals([], pending)).toEqual([]); // другая выбранная Session
  expect(isNewLiveMessage(selectedHistory, request)).toBe(false);
});

test('локальная реплика, очередь и история заменяют друг друга только по id', () => {
  const local = [{id:'a', text:'тест'}, {id:'b', text:'тест'}];
  const queue = [{clientMessageId:'a', id:3, kind:'queued'}];
  const history = [{clientMessageId:'a', cursor:4, kind:'cancelled'}];
  expect(uniqueMessages([...history, {...history[0], cursor:5}])).toEqual(history);
  expect(deliveryRows(new Set(), queue, local).map(m => m.kind)).toEqual(['queued','preparing']);
  expect(deliveryRows(new Set([history[0].clientMessageId]), queue, local).map(m => m.key)).toEqual(['b']);
  expect(deliveryRows(new Set(), queue, []).map(m => m.key)).toEqual(['a']);
});

test('обновления ответа с одним cursor заменяют текст без дублей', () => {
  const first = {cursor:2, kind:'agent', text:'Да'};
  const last = {...first, text:'Далее'};
  expect(receiveMessage([first], last)).toEqual([last]);
  expect(mergeHistory([first], [last], 2).messages).toEqual([last]);
});

test('пустая карточка без cursor не попадает в историю, ссылка приложения сохраняется', () => {
  const empty = {kind:'agent', text:'', preview:{}};
  expect(receiveMessage([], empty)).toEqual([]);
  const app = {...empty, cursor:1, preview:{id:'app', url:'/app'}};
  expect(receiveMessage([], app)).toEqual([app]);
});

test('голосовое до ACK замещается своей записью в очереди или истории только по UUID', () => {
  const local = [{key:'v1', afterCursor:1}, {key:'v2', afterCursor:1}];
  const accepted = [{cursor:1, clientMessageId:'v1'}];
  expect(insertVoices(accepted, local, new Set(['v1']))).toEqual([...accepted, local[1]]);
  expect(insertVoices([], local, new Set(['v2']))).toEqual([local[0]]);
});

test('завершение звонка обновляет строку на месте и сохраняет остальные сообщения', () => {
  const call = {kind:'call', cursor:2, callId:'a'};
  const other = {kind:'call', cursor:4, callId:'b'};
  const end = {...call, durationMs:90000};
  const initial = [call, ...messages(3), other];
  const updated = receiveMessage(initial, end);
  expect(receiveMessage(updated, end)).toEqual([end, ...messages(3), other]);
  expect(mergeHistory(updated, [end, ...messages(3), other], 4).messages).toEqual(updated);
});

test('устаревшая страница не скрывает уже полученную позднюю реплику', () => {
  const empty = {kind:'call', cursor:8, callId:'late', durationMs:0, hasTurns:false};
  const real = {...empty, hasTurns:true, revision:1};
  const after = mergeHistory([real], [empty], 8);
  expect(after.messages).toEqual([real]);
  expect(mergeHistory([empty], [real], 8).messages).toEqual([real]);
});

test('после реконнекта ранее пустой звонок до текущей страницы снова виден в исходном месте', () => {
  const call = {kind:'call', cursor:1, callId:'late', durationMs:6000, hasTurns:false};
  const page = messages(2,3,4);
  const result = mergeHistory([call,...page], page, 4, [{callId:'late',durationMs:6000,hasTurns:true}]);
  expect(result.overlap).toBe(true);
  expect(result.messages).toEqual([{...call,hasTurns:true},...page]);
});

test('раннее live-сообщение с cursor встаёт между сообщениями', () => {
  const history = [{cursor:100, kind:'agent', text:'ответ'}, {cursor:110, kind:'agent', progress:true, text:'Применю'}];
  const live = {cursor:50, kind:'user', clientMessageId:'00000000-0000-4000-8000-000000000001', text:'поручение'};
  expect(receiveMessage(history, live).map(m => m.cursor)).toEqual([50, 100, 110]);
});

test('устаревшая страница и live не снимают подтверждения того же сообщения', () => {
  const agent = {cursor:2, kind:'agent', text:'Да', seenAt:200};
  const user = {cursor:1, kind:'user', text:'Вопрос', acceptedAt:100};
  const page = [{...user, acceptedAt:null}, {...agent, seenAt:null}];
  expect(mergeHistory([user, agent], page, 2).messages).toEqual([user, agent]);
  expect(receiveMessage([agent], page[1])).toEqual([agent]);
  expect(receiveMessage([page[0]], user)).toEqual([user]);
});

test('пришедшая реплика заменяет старое предупреждение с тем же ID в любом порядке',()=>{
  const uncertain={cursor:1,kind:'uncertain',clientMessageId:'a'};
  const user={cursor:2,kind:'user',clientMessageId:'a'};
  const other={cursor:3,kind:'uncertain',clientMessageId:'b'};
  expect(uniqueMessages([uncertain,user,other])).toEqual([user,other]);
  expect(uniqueMessages([user,uncertain,other])).toEqual([user,other]);
});

test('обычная лента сохраняет порядок текста и голоса при позднем ACK после смены чата', () => {
  const order = createSendOrder();
  const old = {kind:'agent', key:'old', cursor:10};
  const text = {kind:'preparing', id:'A', key:'A', localOrder:1};
  const voice = {kind:'voice', key:'B', afterCursor:10, localOrder:2};
  const echo = (key,cursor) => ({kind:'user', key, clientMessageId:key, cursor});
  const show = (history, local, queue=[]) => {
    const accepted = new Set(history.map(m=>m.clientMessageId));
    const rows = insertVoices(history, local.filter(m=>m.kind==='voice'), accepted);
    rows.push(...deliveryRows(accepted, queue, local.filter(m=>m.kind==='preparing')));
    return order(1, rows, local, true).map(m=>m.key);
  };
  expect(show([old], [text])).toEqual(['old','A']);
  expect(show([old], [voice,text])).toEqual(['old','A','B']);
  expect(order(2, [old], [], true)).toEqual([old]);
  order(1, [], [], false);
  expect(show([old], [voice], [{clientMessageId:'A'}])).toEqual(['old','A','B']);
  expect(show([old,echo('A',11)], [voice])).toEqual(['old','A','B']);
  expect(show([old,echo('A',11),echo('B',12)], [])).toEqual(['old','A','B']);
  expect(show([old], [voice,{...text,localOrder:3}])).toEqual(['old','B','A']);
  expect(show([old,echo('B',11)], [{...text,localOrder:3}])).toEqual(['old','B','A']);
});
