import { expect, test } from 'bun:test';
import { createHistoryLoader } from './history-loader.js';

const rows = (...cursors) => cursors.map(cursor => ({cursor}));

function setup(messages = [], target = null) {
  const view = {id:'a', messages, requests:[]};
  const loader = createHistoryLoader({
    selected: () => view.id,
    history: () => view.messages,
    target: () => target,
    position: messages.length > 0,
    request(query) {
      const pending = Promise.withResolvers();
      view.requests.push({query, ...pending});
      return pending.promise;
    },
    setQueue: queue => { view.queue = queue; },
    loading: mode => { view.loading = mode; },
    commit: result => Object.assign(view, result),
  });
  return {view, loader, requests:view.requests};
}

test('поздняя вторая страница не меняет историю и очередь другой Session', async () => {
  const {loader, view, requests} = setup();
  const old = loader.open();
  requests[0].resolve({messages:rows(8), hasMore:true, queue:['a']});
  await requests[0].promise;
  expect(requests[1].query).toEqual({type:'read', id:'a', before:8});
  view.id = 'b';
  const next = loader.open();
  requests[2].resolve({messages:rows(1), queue:['b']});
  await next;
  requests[1].resolve({messages:rows(7), queue:['late']});
  await old;
  expect(view.messages).toEqual(rows(1));
  expect(view.queue).toEqual(['b']);
});

test('переподключение вытесняет догрузку той же Session и сохраняет живые сообщения', async () => {
  const {loader, view, requests} = setup(rows(3));
  const old = loader.older();
  const sync = loader.sync();
  requests[0].resolve({messages:rows(2), queue:['late']});
  await old;
  expect(view.loading).toBe('sync');
  expect(view.queue).toBeUndefined();
  view.messages.push({cursor:5});
  requests[1].resolve({messages:rows(3, 4), queue:[]});
  await sync;
  expect(view.messages).toEqual(rows(3, 4, 5));
  expect(view.loading).toBeNull();
});

test('при восстановлении позиции обновляет звонки с первой страницы и заполняет разрыв', async () => {
  const call = {kind:'call', cursor:1, callId:'a', hasTurns:false, durationMs:10};
  const active = {...call, cursor:2, callId:'b', hasTurns:true, durationMs:null};
  const done = {...call, cursor:3, callId:'c', hasTurns:true};
  const {loader, view, requests} = setup([call, active, done, ...rows(4)]);
  view.messages.push({cursor:7});
  const sync = loader.sync();
  expect(requests[0].query.refreshCalls).toEqual(['a', 'b']);
  requests[0].resolve({messages:rows(6), hasMore:true, refreshedCalls:[{callId:'a', hasTurns:true}, {callId:'b', durationMs:12}]});
  await requests[0].promise;
  expect(requests[1].query).toEqual({type:'read', id:'a', before:6});
  requests[1].resolve({messages:rows(3, 4, 5), queue:['latest'], hasMore:false});
  await sync;
  expect(view.messages).toEqual([{...call, hasTurns:true}, {...active, durationMs:12}, done, ...rows(4, 5, 6, 7)]);
  expect(view.queue).toEqual(['latest']);
  expect(view.replace).toBe(false);
  expect(view.hasMore).toBeUndefined();
});

test('переход к ответу и догрузка используют самый ранний курсор без дублей', async () => {
  const {loader, view, requests} = setup([], 3);
  const open = loader.open();
  for (const [index, cursor] of [5, 4, 3].entries()) {
    requests[index].resolve({messages:rows(cursor), hasMore:true});
    await requests[index].promise;
  }
  await open;
  expect(view.missing).toBe(false);
  const older = loader.older();
  expect(requests.map(r => r.query.before)).toEqual([undefined, 5, 4, 3]);
  requests[3].resolve({messages:rows(2, 3), hasMore:false});
  await older;
  expect(view.messages).toEqual(rows(2, 3, 4, 5));
  expect(view.hasMore).toBe(false);
});

test('после ошибки повторяет запрос, при разрыве ждёт переподключения', async () => {
  const {loader, view, requests} = setup();
  const open = loader.open();
  requests[0].reject(new Error('timeout'));
  await open;
  expect(view.loading).toBe('open');
  await Bun.sleep(900);
  expect(requests[1].query).toEqual(requests[0].query);
  requests[1].reject({disconnected:true});
  await requests[1].promise.catch(() => {});
  expect(view.loading).toBeNull();
});

test('ранний live не сдвигает before для older и не теряет сообщения', async () => {
  const {loader, view, requests} = setup(rows(100, 110));
  view.messages = rows(50, 100, 110);
  const older = loader.older();
  expect(requests[0].query).toEqual({type:'read', id:'a', before:100});
  requests[0].resolve({messages:rows(40, 50, 70, 90), hasMore:false});
  await older;
  expect(view.messages).toEqual(rows(40, 50, 70, 90, 100, 110));
});

test('sync без пересечения переносит границу на новое окно', async () => {
  const {loader, view, requests} = setup();
  const open = loader.open();
  requests[0].resolve({messages:rows(100, 110), hasMore:true});
  await requests[0].promise;
  expect(requests[1].query).toEqual({type:'read', id:'a', before:100});
  requests[1].resolve({messages:rows(90), hasMore:false});
  await open;
  expect(view.messages).toEqual(rows(90, 100, 110));
  const sync = loader.sync();
  requests[2].resolve({messages:rows(140, 150), hasMore:true});
  await sync;
  expect(view.messages).toEqual(rows(140, 150));
  const older = loader.older();
  expect(requests[3].query).toEqual({type:'read', id:'a', before:140});
  requests[3].resolve({messages:rows(120, 130), hasMore:true});
  await older;
  expect(view.messages).toEqual(rows(120, 130, 140, 150));
});

test('sync с пересечением сохраняет непрерывную границу после reset', async () => {
  const {loader, view, requests} = setup();
  const open = loader.open();
  requests[0].resolve({messages:rows(90, 100, 110), hasMore:false});
  await open;
  loader.reset({top:0});
  const sync = loader.sync();
  requests[1].resolve({messages:rows(100, 110), hasMore:true});
  await sync;
  expect(view.messages).toEqual(rows(90, 100, 110));
  const older = loader.older();
  expect(requests[2].query).toEqual({type:'read', id:'a', before:90});
});

test('возврат из Specialist через сохранённую историю и sync сохраняет границу страницы', async () => {
  const page = rows(...Array.from({length:30}, (_, i) => 100 + i));
  const {loader, view, requests} = setup();
  const open = loader.open();
  requests[0].resolve({messages:page, hasMore:false});
  await open;
  view.messages = rows(50, ...Array.from({length:30}, (_, i) => 100 + i));
  const saved = {history:view.messages, position:{top:0}};
  view.id = 'b';
  view.messages = rows(300);
  loader.reset();
  const specialist = loader.open();
  requests[1].resolve({messages:rows(300), hasMore:false});
  await specialist;
  view.id = 'a';
  view.messages = saved.history;
  loader.reset(saved.position);
  const sync = loader.sync();
  requests[2].resolve({messages:page, hasMore:false});
  await sync;
  const older = loader.older();
  expect(requests[3].query).toEqual({type:'read', id:'a', before:100});
});

test('новый загрузчик с сохранённой историей и позицией восстанавливает границу по sync', async () => {
  const page = rows(...Array.from({length:30}, (_, i) => 100 + i));
  const {loader, view, requests} = setup(rows(50, ...Array.from({length:30}, (_, i) => 100 + i)));
  const sync = loader.sync();
  requests[0].resolve({messages:page, hasMore:false});
  await sync;
  expect(view.messages).toEqual(rows(50, ...Array.from({length:30}, (_, i) => 100 + i)));
  const older = loader.older();
  expect(requests[1].query).toEqual({type:'read', id:'a', before:100});
});

test('восстановление границы не теряет ранее загруженную старую историю', async () => {
  const page = rows(...Array.from({length:30}, (_, i) => 100 + i));
  const saved = rows(40, 70, 90, ...Array.from({length:30}, (_, i) => 100 + i));
  const {loader, view, requests} = setup(saved);
  const sync = loader.sync();
  requests[0].resolve({messages:page, hasMore:true});
  await sync;
  expect(view.messages).toEqual(saved);
  const older = loader.older();
  expect(requests[1].query).toEqual({type:'read', id:'a', before:100});
  requests[1].resolve({messages:rows(40, 70, 90), hasMore:false});
  await older;
  expect(view.messages).toEqual(saved);
});

test('reset той же Session не сдвигает границу из-за раннего live', async () => {
  const {loader, view, requests} = setup();
  const open = loader.open();
  requests[0].resolve({messages:rows(100, 110), hasMore:false});
  await open;
  view.messages = rows(50, 100, 110);
  loader.reset({top:0});
  const older = loader.older();
  expect(requests[1].query).toEqual({type:'read', id:'a', before:100});
});

test('reset другой Session не переносит старую границу', async () => {
  const {loader, view, requests} = setup();
  const open = loader.open();
  requests[0].resolve({messages:rows(100, 110), hasMore:false});
  await open;
  view.id = 'b';
  view.messages = rows(200, 210);
  loader.reset({top:0});
  const older = loader.older();
  expect(requests[1].query).toEqual({type:'read', id:'b', before:200});
});

test('revalidate the same history but always take the new queue, forget version on reset', async () => {
  const {view, loader, requests} = setup();
  const open = loader.open();
  requests[0].resolve({messages:rows(5), version:'v1', queue:[1]});
  await open;
  const sync = loader.sync();
  expect(requests[1].query.pageVersion).toBe('v1');
  requests[1].resolve({unchanged:true, version:'v1', queue:[2]});
  await sync;
  expect(view.messages).toEqual(rows(5));
  expect(view.queue).toEqual([2]);
  loader.reset();
  const fresh = loader.open();
  expect(requests[2].query.pageVersion).toBe('');
  requests[2].resolve({messages:rows(6)});
  await fresh;
});

test('reconstruct the validated suffix, refresh the queue and forget versions on Host change', async () => {
  const {loader, view, requests} = setup();
  const open = loader.open();
  requests[0].resolve({version:'a1',messages:rows(1,4,8)});
  await open;
  const sync = loader.sync();
  expect(requests[1].query.pageVersion).toBe('a1');
  requests[1].resolve({base:'a1',keep:2,messages:rows(11),queue:['new'],version:'a2'});
  await sync;
  expect(view.messages).toEqual(rows(1,4,8,11));
  expect(view.queue).toEqual(['new']);
  loader.reset();
  view.messages = [];
  const other = loader.open();
  expect(requests[2].query.pageVersion).toBe('');
  requests[2].resolve({messages:rows(9)});
  await other;
  expect(view.messages).toEqual(rows(9));
});

test('returning to a Worker validates its own page and evicts old pages', async () => {
  const {loader, view, requests} = setup();
  async function visit(id, expected) {
    view.id = id;
    view.messages = [];
    loader.reset(undefined,true);
    const open = loader.open();
    const request = requests.at(-1);
    expect(request.query.pageVersion).toBe(expected);
    expect(view.messages).toEqual([]);
    request.resolve(expected ? {unchanged:true,version:id} : {messages:rows(id.charCodeAt(0)),version:id});
    await open;
    expect(view.messages).toEqual(rows(id.charCodeAt(0)));
  }
  await visit('a','');
  await visit('b','');
  await visit('a','a');
  await visit('c','');
  await visit('d','');
  await visit('b','');
});

test('сверяет старую неопределённость вне страницы по cursor и ID, сохраняет остальные',async()=>{
  const uncertain=cursor=>({cursor,clientMessageId:'msg'+cursor,kind:'uncertain'});
  const {loader,view,requests}=setup([uncertain(1),uncertain(2),uncertain(3),...rows(40)]);
  const sync=loader.sync();
  expect(requests[0].query.refreshUncertain).toEqual([1,2,3]);
  requests[0].resolve({messages:rows(40,41),hasMore:true,deliveryUpdates:[
    {cursor:1,clientMessageId:'msg1',superseded:true},
    {cursor:2,clientMessageId:'msg2',agentReceived:true},
    {cursor:3,clientMessageId:'other',superseded:true},
  ]});
  await sync;
  expect(view.messages).toEqual([{...uncertain(2),agentReceived:true},uncertain(3),...rows(40,41)]);
});
