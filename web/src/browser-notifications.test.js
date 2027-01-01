import { test, expect, beforeEach, afterEach } from 'bun:test';
import { notificationsEnabled, shouldNotify, createReplyNotifications, setNotificationsEnabled } from './browser-notifications.js';
test('уведомление только для непустого ответа в скрытой вкладке с разрешением', () => {
  const state = {enabled:true, permission:'granted', text:'Ответ', visibility:'hidden', native:false};
  expect(shouldNotify(state)).toBe(true);
  for (const change of [{enabled:false}, {permission:'denied'}, {text:'  '}, {visibility:'visible'}, {native:true}]) expect(shouldNotify({...state, ...change})).toBe(false);
});


const hello = (replyCursor, replyHost = 'A') => ({type:'hello', replyHost, replyCursor});
const live = cursor => ({type:'secretary_reply', cursor, text:'Ответ ' + cursor});
const page = (through, cursors, hasMore = false) => ({through, items:cursors.map(live), hasMore});
let records, storage, shown, commands, opened, clients, timers, restore, reply;
function client({native = false, hosted = false} = {}) {
  const c = createReplyNotifications({native, hosted, open:id => opened.push(id), request:async command => {
    commands.push(command);
    if (command.type === 'replies') return reply(command.after);
  }});
  clients.push(c);
  return c;
}
async function tick() {
  await Bun.sleep(0);
  for (const fn of timers.splice(0)) fn();
  await Bun.sleep(0);
}
beforeEach(async () => {
  reply = undefined;
  storage = new Map();
  shown = []; commands = []; opened = []; clients = []; timers = []; restore = [];
  records = new Map();
  let lock = Promise.resolve();
  const globals = {
    localStorage:{getItem:k => storage.get(k) ?? null, setItem:(k,v) => storage.set(k,String(v)), removeItem:k => storage.delete(k)},
    Notification:class {
      static permission = 'granted';
      static requestPermission() { return this.permission; }
      constructor(_, options) { this.body = options.body; shown.push(this); }
      close() { this.closed = true; }
    },
    indexedDB:{open() {
      const db = {
        close() {},
        transaction() {
          const store = {
            get(key) {
              const request = {};
              lock = lock.then(() => {
                request.result = structuredClone(records.get(key));
                request.onsuccess();
                tx.oncomplete?.();
              });
              return request;
            },
            put(value,key) { records.set(key,structuredClone(value)); },
          };
          const tx = {objectStore:() => store};
          return tx;
        },
      };
      const opening = {result:db};
      queueMicrotask(() => opening.onsuccess());
      return opening;
    }},
    navigator:{locks:{request:(_, fn) => lock = lock.then(fn, fn)}},
    document:{visibilityState:'visible'},
    setTimeout:fn => timers.push(fn),
    clearTimeout:id => { timers[id-1] = () => {}; },
  };
  for (const [name,value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis,name);
    restore.push(() => old ? Object.defineProperty(globalThis,name,old) : delete globalThis[name]);
    Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});
  }
  await setNotificationsEnabled(true);
});
afterEach(() => {
  for (const c of clients) c.destroy();
  for (const fn of restore) fn();
});

test('две видимые вкладки, другой чат, клик и прочтение', async () => {
  const a = client(), b = client();
  for (const c of [a,b]) {
    c.receive(hello(4));
    c.receive(live(5));
    c.receive(live(6));
  }
  await Bun.sleep(0);
  expect(shown).toHaveLength(0);
  a.seen(5);
  await tick();
  expect(shown.map(n => n.body)).toEqual(['Ответ 6']);
  shown[0].onclick();
  expect(opened).toEqual([6]);
  expect(commands).toEqual([{type:'replySeen',cursor:5}]);
  expect(JSON.stringify([...storage,...records])).not.toContain('Ответ');
});

test('граница переживает перезагрузку, страницы и live пересекаются', async () => {
  const a = client();
  a.receive(hello(0));
  await tick();
  a.destroy();
  const b = client();
  reply = after => after === 0 ? page(3,[1,3],true) : page(7,[6,7]);
  b.receive(hello(6));
  b.receive(live(7));
  b.receive(live(8));
  b.receive({type:'replySeen',cursor:3});
  for (let i=0;i<4;i++) await tick();
  expect(commands).toEqual([{type:'replies',after:0},{type:'replies',after:3}]);
  expect(shown.map(n => n.body)).toEqual(['Ответ 1','Ответ 6','Ответ 7','Ответ 8']);
  b.disconnect();
  reply = () => page(9,[]);
  b.receive(hello(9));
  await tick();
  // Reconciliation starts just before the oldest still visible card.
  expect(commands.at(-1).after).toBe(0);
  expect(shown.every(card => card.closed)).toBe(true);
});

test('ошибка страницы не даёт live перескочить пропущенный ответ', async () => {
  const c = client();
  c.receive(hello(1));
  await tick();
  reply = () => { throw Error('offline'); };
  c.receive(hello(3));
  c.receive(live(4));
  await tick();
  reply = () => page(4,[2,4]);
  c.receive(hello(4));
  await tick();
  expect(commands.map(x => x.after)).toEqual([1,1]);
  expect(shown.map(x => x.body)).toEqual(['Ответ 4','Ответ 2']);
});

test('выключение отменяет отложенный показ и пропускает накопленное', async () => {
  const c = client();
  c.receive(hello(1));
  await tick();
  c.receive(live(2));
  await setNotificationsEnabled(false);
  c.receive(live(3));
  c.disconnect();
  await setNotificationsEnabled(true);
  c.receive(hello(5));
  c.receive(live(6));
  await tick();
  expect(commands).toEqual([]);
  expect(shown.map(x => x.body)).toEqual(['Ответ 6']);
});

test('смена Host и destroy отменяют старую страницу и таймеры', async () => {
  const c = client();
  c.receive(hello(1));
  await tick();
  let resolve;
  reply = () => new Promise(done => { resolve = done; });
  c.receive(hello(3));
  await Bun.sleep(0);
  c.receive(live(4));
  c.disconnect();
  c.receive(hello(0,'B'));
  resolve(page(3,[2]));
  c.receive(live(1));
  await tick();
  c.receive(live(2));
  c.destroy();
  await tick();
  expect(shown.map(x => x.body)).toEqual(['Ответ 1']);
});

test('WebView только подтверждает прочтение даже без разрешения', async () => {
  const c = client({native:true});
  Notification.permission = 'denied';
  c.receive(hello(1));
  c.receive(hello(3));
  c.receive(live(4));
  await c.seen(4);
  await tick();
  expect(commands).toEqual([{type:'replySeen',cursor:4}]);
  expect(shown).toEqual([]);
});

test('старый сервер сохраняет показ в фоне без новых команд', async () => {
  const c = client();
  c.receive({type:'hello'});
  document.visibilityState = 'hidden';
  c.receive({type:'secretary_reply',text:'Ответ'});
  await c.seen(1);
  await tick();
  expect(commands).toEqual([]);
  expect(shown.map(x => x.body)).toEqual(['Ответ']);
});

test('без Web Locks, повторная проверка разрешения и отозванная карточка', async () => {
  navigator.locks = undefined;
  const c = client();
  c.receive(hello(1));
  c.receive(live(2));
  Notification.permission = 'denied';
  await tick();
  Notification.permission = 'granted';
  c.receive(live(3));
  await tick();
  c.receive({type:'replySeen',cursor:3});
  expect(shown.map(x => x.body)).toEqual(['Ответ 3']);
  expect(shown[0].closed).toBe(true);
});

test('запоздалое разрешение не включает отключённую настройку', async () => {
  let resolve;
  Notification.requestPermission = () => new Promise(done => { resolve = done; });
  const enable = setNotificationsEnabled(true);
  await setNotificationsEnabled(false);
  resolve('granted');
  await enable;
  const c = client();
  c.receive(hello(0));
  c.receive(live(1));
  await tick();
  expect(shown).toEqual([]);
});

test('ошибка создания карточки оставляет ответ для следующего подключения', async () => {
  const c = client();
  c.receive(hello(0));
  await tick();
  const original = Notification;
  globalThis.Notification = class {
    static permission = 'granted';
    constructor() { throw Error('unsupported'); }
  };
  c.receive(live(1));
  await tick();
  globalThis.Notification = original;
  reply = () => page(1,[1]);
  c.receive(hello(1));
  await tick();
  expect(commands).toEqual([{type:'replies',after:0}]);
  expect(shown.map(x => x.body)).toEqual(['Ответ 1']);
});

test('страница без продвижения не зацикливает запросы', async () => {
  const c = client();
  c.receive(hello(0));
  await tick();
  reply = () => page(0,[],commands.length < 3);
  c.receive(hello(2));
  await tick();
  expect(commands).toHaveLength(1);
});

test('частично показанная страница не дублирует первую карточку', async () => {
  const c = client();
  c.receive(hello(0));
  await tick();
  const original = Notification;
  globalThis.Notification = class extends original {
    constructor(title, options) {
      if (options.body === 'Ответ 2') throw Error('failed');
      super(title, options);
    }
  };
  reply = () => page(2,[1,2]);
  c.receive(hello(2));
  await tick();
  globalThis.Notification = original;
  c.receive(hello(2));
  await tick();
  expect(shown.map(x => x.body)).toEqual(['Ответ 1','Ответ 2']);
});

test('включение в открытой вкладке сохраняет границу до первого разрыва', async () => {
  await setNotificationsEnabled(false);
  const c = client();
  c.receive(hello(4));
  c.receive(live(5));
  await setNotificationsEnabled(true);
  c.disconnect();
  reply = () => page(6,[6]);
  c.receive(hello(6));
  await tick();
  expect(commands).toEqual([{type:'replies',after:5}]);
  expect(shown.map(x => x.body)).toEqual(['Ответ 6']);
});

test.each(['с Web Locks','без Web Locks'])('после включения ошибка первой карточки оставляет пробел до переподключения (%s)', async mode => {
  if (mode === 'без Web Locks') navigator.locks = undefined;
  await setNotificationsEnabled(false);
  const c = client();
  c.receive(hello(4));
  await setNotificationsEnabled(true);
  const original = Notification;
  globalThis.Notification = class extends original {
    constructor(title, options) {
      if (options.body === 'Ответ 7') throw Error('failed');
      super(title, options);
    }
  };
  c.receive(live(7));
  c.receive(live(11));
  await tick();
  expect(shown.map(x => x.body)).toEqual(['Ответ 11']);
  globalThis.Notification = original;
  reply = () => page(11,[7,11]);
  c.receive(hello(11));
  await tick();
  expect(commands).toEqual([{type:'replies',after:4}]);
  expect(shown.map(x => x.body)).toEqual(['Ответ 11','Ответ 7']);
});

test('после отката базы новый ответ может повторно использовать старый курсор', async () => {
  const c = client();
  c.receive(hello(12));
  await tick();
  c.receive(hello(3));
  c.receive(live(12));
  await tick();
  expect(commands).toEqual([]);
  expect(shown.map(x => x.body)).toEqual(['Ответ 12']);
});

test.each(['с Web Locks','без Web Locks'])('две вкладки с устаревшим localStorage %s', async mode => {
  if (mode === 'без Web Locks') navigator.locks = undefined;
  const a = client(), b = client();
  for (const c of [a,b]) c.receive(hello(14));
  await tick();
  // Chromium может передать блокировку до обновления localStorage другого процесса.
  const snapshot = new Map(storage);
  localStorage.getItem = k => snapshot.get(k) ?? null;
  for (const c of [a,b]) c.receive(live(19));
  await tick();
  expect(shown.map(x => x.body)).toEqual(['Ответ 19']);
});

test('при переходе на IndexedDB старую границу и показанные ответы переносим один раз', async () => {
  const name = 'browser-notifications:A';
  storage.set(name, JSON.stringify({version:'',through:4,ids:[14]}));
  const c = client();
  reply = () => page(19,[9,14,19]);
  c.receive(hello(19));
  await tick();
  c.receive(hello(19));
  await tick();
  expect(commands).toEqual([{type:'replies',after:4},{type:'replies',after:8}]);
  expect(shown.map(x => x.body)).toEqual(['Ответ 9','Ответ 19']);
});

test('после реконнекта снимается только прочитанная в другом клиенте карточка', async () => {
  const c = client();
  c.receive(hello(4));
  c.receive(live(5));
  c.receive(live(6));
  await tick();
  c.disconnect();
  reply = () => page(6,[6]);
  c.receive(hello(6));
  await tick();
  expect(shown).toHaveLength(2);
  expect(shown[0].closed).toBe(true);
  expect(shown[1].closed).toBeFalsy();
});

test.each(['A','B'])('клик без связи ждёт подтверждения исходного Host, подключение к %s', async host => {
  const c = client();
  c.receive(hello(4));
  c.receive(live(5));
  await tick();
  c.disconnect();
  shown[0].onclick();
  expect(opened).toEqual([]);
  c.receive(hello(5,host));
  await tick();
  expect(opened).toEqual(host === 'A' ? [5] : []);
});

test('сверка старых карточек проходит все страницы до новых ответов', async () => {
  const c = client();
  c.receive(hello(1));
  for (const id of [2,3,4]) c.receive(live(id));
  await tick();
  c.disconnect();
  reply = after => after === 1 ? page(2,[2],true) : page(5,[4,5]);
  c.receive(hello(5));
  for (let i=0;i<3;i++) await tick();
  expect(commands.map(c => c.after)).toEqual([1,2]);
  expect(shown.map(c => c.body)).toEqual(['Ответ 2','Ответ 3','Ответ 4','Ответ 5']);
  expect(shown.map(c => !!c.closed)).toEqual([false,true,false,false]);
});

test.each(['A','B'])('повторное включение без сети сохраняет границу только исходного Host, подключение к %s', async host => {
  const c = client();
  c.receive({...hello(4), replyHost:'A'});
  await tick();
  c.disconnect();
  await setNotificationsEnabled(false);
  await setNotificationsEnabled(true);
  reply = () => page(5,[5]);
  c.receive({...hello(5), replyHost:host});
  await tick();
  expect(commands).toEqual(host === 'A' ? [{type:'replies',after:4}] : []);
  expect(shown.map(x => x.body)).toEqual(host === 'A' ? ['Ответ 5'] : []);
});

test('чтение в треде подтверждается на том же Host после обрыва, без переноса на другой', async () => {
  const calls = [];
  const c = createReplyNotifications({native:true, request:async command => {
    calls.push(command);
    throw Object.assign(new Error(), {disconnected:true});
  }});
  clients.push(c);
  const connect = name => c.receive({...hello(1, name), readSync:true});
  connect('host');
  await c.seen(8, 3);
  c.disconnect();
  connect('host');
  await tick();
  const receipt = {type:'replySeen', cursor:8, sessionId:3, replyHost:'host'};
  expect(calls).toEqual([receipt, receipt]);
  c.receive(receipt);
  c.disconnect();
  connect('host');
  await tick();
  expect(calls).toHaveLength(2);
  await c.seen(9, 3);
  c.disconnect();
  connect('other');
  await tick();
  expect(calls).toHaveLength(3);
});

test('чтение одного ответа на двух вкладках закрывает уведомление и не подтверждает соседний', async () => {
  const pc = client(), phone = client();
  for (const c of [pc, phone]) c.receive({...hello(10), readSync:true});
  phone.receive(live(11));
  phone.receive(live(12));
  await tick();
  expect(shown).toHaveLength(2);
  await pc.seen(11, 1);
  expect(commands).toEqual([{type:'replySeen',cursor:11,sessionId:1,replyHost:'A'}]);
  for (const c of [pc, phone]) c.receive(commands[0]);
  expect(shown[0].closed).toBe(true);
  expect(shown[1].closed).toBeUndefined();
  await phone.seen(11, 1);
  expect(commands).toHaveLength(1);
});

test('таймаут чтения повторяет тот же запрос и останавливается после подтверждения', async () => {
  const c = createReplyNotifications({native:true, request:async command => {
    commands.push(command);
    if (commands.length === 1) throw Object.assign(new Error(), {uncertain:true});
  }});
  clients.push(c);
  c.receive({...hello(7), readSync:true});
  await c.seen(7, 3);
  await tick();
  await c.seen(7, 3);
  await tick();
  expect(commands).toHaveLength(2);
  expect(commands[0]).toEqual(commands[1]);
});

test('видимость сразу после повторного hello не дублирует replySeen', async () => {
  const c = client({native:true});
  for (let i=0; i<2; i++) {
    c.receive({...hello(7), readSync:true});
    await c.seen(7, 3);
    await tick();
  }
  expect(commands).toHaveLength(2);
});

test.each([5,12])('запоздалый hello другой вкладки отличим от отката базы, актуальная граница %d', async maximum => {
  const a = client(), b = createReplyNotifications({native:false,request:async command => {
    commands.push(command);
    return hello(maximum);
  }});
  clients.push(b);
  a.receive({...hello(10),readSync:true});
  a.receive(live(12));
  await tick();
  b.receive({...hello(5),readSync:true});
  b.receive(live(12));
  await tick();
  expect(shown).toHaveLength(maximum === 5 ? 2 : 1);
  expect(commands).toEqual([{type:'replyWatermark'}]);
});

test.each([10,12])('разрозненные отметки при through=10 и границе сервера %d',async maximum=>{
  const name = 'browser-notifications:A';
  records.set(name,{version:'',through:10,ids:[12]});
  const c = createReplyNotifications({native:false,request:async command=>{
    commands.push(command);
    if (command.type==='replies') return page(12,[12]);
    return hello(maximum);
  }});
  clients.push(c);
  c.receive({...hello(10),readSync:true});
  await tick();
  c.receive(live(12));
  await tick();
  expect(shown.map(x=>x.body)).toEqual(maximum===10 ? ['Ответ 12'] : []);
  expect(commands[0]).toEqual({type:'replyWatermark'});
});

test('сверка после отката сохраняет прочтение другой вкладкой во время запроса',async()=>{
  const name = 'browser-notifications:A';
  records.set(name,{version:'',through:10,ids:[12]});
  const c = createReplyNotifications({native:false,request:async()=>{
    records.get(name).ids.push(13);
    return hello(10);
  }});
  clients.push(c);
  c.receive({...hello(10),readSync:true});
  await tick();
  expect(records.get(name).ids).toEqual([13]);
});

test('чтение в другом треде не снимает карточку Secretary с тем же курсором', async () => {
  const c = client();
  c.receive({...hello(10), readSync:true});
  c.receive(live(11));
  await tick();
  c.receive({type:'replySeen', cursor:11, sessionId:3});
  await c.seen(11, 4);
  expect(shown[0].closed).toBeUndefined();
  await c.seen(11, 1);
  expect(commands.map(command => command.sessionId)).toEqual([4, 1]);
  expect(shown[0].closed).toBe(true);
});

test('новая граница другой вкладки не мешает убрать старый ID при откате базы', async () => {
  const name = 'browser-notifications:A';
  records.set(name, {version:'', through:10, ids:[12]});
  const c = createReplyNotifications({native:false, request:async command => {
    commands.push(command);
    // Another tab advanced the cursor and read 13 after the server took its snapshot.
    records.set(name, {version:'', through:11, ids:[12,13]});
    return hello(10);
  }});
  clients.push(c);
  c.receive({...hello(10), readSync:true});
  await tick();
  expect(commands).toEqual([{type:'replyWatermark'}]);
  expect(records.get(name)).toEqual({version:'', through:11, ids:[13]});
  for (const cursor of [11,12,12,13]) c.receive(live(cursor));
  await tick();
  expect(shown.map(x=>x.body)).toEqual(['Ответ 12']);
});

test('общий адрес не наследует включение обычного Host и ждёт подтверждённый hello', async () => {
  const c = client({hosted:true});
  expect(notificationsEnabled()).toBe(true);
  expect(notificationsEnabled(null)).toBe(false);
  let prompts = 0;
  Notification.requestPermission = () => { prompts++; return 'granted'; };
  await setNotificationsEnabled(true, null);
  expect(prompts).toBe(0);
  document.visibilityState = 'hidden';
  c.receive({type:'hello'});
  c.receive(live(1));
  c.receive(hello(1));
  c.receive(live(2));
  await tick();
  expect(shown).toEqual([]);
  expect(notificationsEnabled('A')).toBe(false);
  expect(notificationsEnabled()).toBe(true);
});

test('выбор и отмена уведомлений независимы для двух Host на одном адресе', async () => {
  const a = client({hosted:true}), b = client({hosted:true});
  a.receive(hello(0));
  b.receive(hello(0, 'B'));
  await setNotificationsEnabled(true, 'A');
  expect(notificationsEnabled('B')).toBe(false);
  b.receive(live(1));
  await tick();
  expect(shown).toEqual([]);
  await setNotificationsEnabled(true, 'B');
  a.receive(live(2));
  b.receive(live(3));
  await setNotificationsEnabled(false, 'A');
  await tick();
  expect(notificationsEnabled('A')).toBe(false);
  expect(notificationsEnabled('B')).toBe(true);
  expect(notificationsEnabled()).toBe(true);
  expect(shown.map(n => n.body)).toEqual(['Ответ 3']);
  b.disconnect();
  b.receive(hello(0));
  expect(shown[0].closed).toBe(true);
  b.receive(live(4));
  await tick();
  expect(shown).toHaveLength(1);
});

test('отклонённый hello снимает карточки и забывает отложенный клик до возврата на Host', async () => {
  const c = client({hosted:true});
  await setNotificationsEnabled(true, 'A');
  c.receive(hello(0));
  c.receive(live(1));
  c.receive(live(2));
  await tick();
  c.disconnect();
  expect(shown[1].closed).toBeFalsy();
  shown[0].onclick();
  c.resetHost();
  expect(shown[1].closed).toBe(true);
  shown[1].onclick();
  c.receive(hello(2));
  await tick();
  expect(opened).toEqual([]);
  expect(commands).toEqual([]);
});

test('ответ на запрос разрешения после смены Host относится только к исходному Host', async () => {
  const c = client({hosted:true});
  c.receive(hello(1));
  let grant;
  Notification.requestPermission = () => new Promise(resolve => { grant = resolve; });
  const enable = setNotificationsEnabled(true, 'A');
  c.receive(hello(1, 'B'));
  await setNotificationsEnabled(false, 'B');
  grant('granted');
  await enable;
  expect(notificationsEnabled('A')).toBe(true);
  expect(notificationsEnabled('B')).toBe(false);
  c.receive(live(2));
  await tick();
  expect(shown).toEqual([]);
});

test('replySeen с id другого чата не закрывает карточку Secretary с тем же cursor', async () => {
  const c = client();
  c.receive({...hello(4), readSync:true});
  c.receive(live(5));
  await tick();
  c.receive({type:'replySeen', id:8, cursor:5, seenAt:100});
  expect(shown[0].closed).toBeFalsy();
  c.receive({type:'replySeen', id:1, cursor:5, seenAt:200});
  expect(shown[0].closed).toBe(true);
});

test('серверная отметка до показа подавляет только точный ответ', async () => {
  const c = client();
  c.receive({...hello(4), readSync:true});
  c.receive({...live(5),seenAt:100});
  c.receive(live(6));
  await tick();
  expect(shown.map(card => card.body)).toEqual(['Ответ 6']);
});

test('диагностика отделяет события браузера от запроса показа и не передаёт текст', async () => {
  const events = [];
  const c = createReplyNotifications({request:async value => events.push(value)});
  clients.push(c);
  c.receive({...hello(4), readSync:true, notificationDiagnostics:1});
  c.receive(live(5));
  await tick();
  expect(events).toHaveLength(0);
  shown[0].onshow();
  c.receive(live(5));
  await tick();
  c.receive({type:'replySeen',cursor:5,id:1,seenAt:200});
  shown[0].onclose();
  c.receive(live(6));
  c.receive({type:'replySeen',cursor:6,id:1,seenAt:205});
  await tick();
  c.receive(live(7));
  await tick();
  shown[1].onerror();
  expect(events).toEqual(['shown','duplicate','closed','suppressed','failed'].map((reason,i) =>
    ({type:'notificationDiagnostic',replyHost:'A',device:'browser',id:1,cursor:[5,5,5,6,7][i],reason})));
});

test('только сервер передаёт время просмотра для конкретного чата и Host', async () => {
  const marks = [];
  const c = createReplyNotifications({native:true, request:async () => ({}), onSeen:(...args)=>marks.push(args)});
  clients.push(c);
  c.receive({...hello(4),readSync:true});
  await c.seen(4,2);
  c.receive({type:'replySeen',cursor:4,id:2,replyHost:'other',seenAt:1});
  c.receive({type:'replySeen',cursor:4,id:2});
  expect(marks).toEqual([]);
  c.receive({type:'replySeen',cursor:4,id:2,seenAt:123});
  expect(marks).toEqual([[2,4,123]]);
});

test('после реконнекта история с seenAt закрывает показанную карточку', async () => {
  const c = client();
  c.receive(hello(1));
  c.receive(live(2));
  await tick();
  c.disconnect();
  reply = () => ({items:[{...live(2),seenAt:300}],through:2,hasMore:false});
  c.receive(hello(2));
  await tick();
  expect(shown[0].closed).toBe(true);
  expect(shown).toHaveLength(1);
});

test('диагностика только по запросу, только с поддержкой Host, старый ответ отбрасывается', async () => {
  let load;
  const pending = Promise.withResolvers();
  const c = createReplyNotifications({native:true, diagnostics:fn => load = fn,
    request:cmd => {commands.push(cmd); return pending.promise;}});
  clients.push(c);
  c.receive(hello(5));
  expect(load).toBeFalsy();
  c.receive({...hello(5), notificationDiagnostics:1});
  expect(commands).toHaveLength(0);
  const old = load;
  const result = load(4);
  expect(commands).toEqual([{type:'notificationDiagnostics',replyHost:'A',id:1,cursor:4}]);
  c.receive({...hello(5,'B'),notificationDiagnostics:1});
  pending.resolve({events:[],seenAt:200,delivery:'unknown'});
  await expect(result).rejects.toThrow();
  await expect(old(5)).rejects.toThrow();
  expect(commands).toHaveLength(1);
  c.disconnect();
  expect(load).toBeFalsy();
});

test('без notificationDiagnostics браузер не шлёт отчёты о показе', async () => {
  const c = client();
  c.receive(hello(4));
  c.receive(live(5));
  await tick();
  shown[0].onshow();
  expect(commands).toHaveLength(0);
});

test('история диагностики уточняет просмотр без новой команды чтения', async () => {
  let load;
  const marks = [];
  const events = [{device:'browser',at:10,client:'tab',reason:'shown'}];
  const c = createReplyNotifications({native:true, diagnostics:fn => load = fn,
    onSeen:(...args) => marks.push(args), request:async cmd => {
      commands.push(cmd);
      return {events, seenAt:15, delivery:'unknown'};
    }});
  clients.push(c);
  c.receive({...hello(7), notificationDiagnostics:1, readSync:true});
  expect(await load(6)).toEqual(events);
  await c.seen(6,1);
  expect(marks).toEqual([[1,6,15]]);
  expect(commands).toEqual([{type:'notificationDiagnostics',id:1,cursor:6,replyHost:'A'}]);
});

test('чистая лента: догоняющие и live показывают только явные и подтверждённые старые ответы',async()=>{
  const c=client();
  c.receive({...hello(0),experimentalMode:true});
  await tick();
  c.disconnect();
  const good={...live(7),replySource:'tool'};
  reply=()=>({items:[live(1),{...live(2),replySource:'fallback'},{...live(3),replySource:'tool',service:true},
    {...live(4),replySource:'tool',delegationIntro:true},{...live(5),replySource:'tool',voice:true},
    {...live(6),confirmed:true},good],through:7,hasMore:false});
  c.receive({...hello(7),experimentalMode:true});
  c.receive(good);
  c.receive({...live(8),replySource:'tool',text:'[report #4 codex /tmp/demo] отчёт'});
  c.receive({...live(9),replySource:'tool',sessionId:2});
  c.receive({...live(10),replySource:'tool',reportId:'fixture'});
  c.receive({...live(11),replySource:'fallback'});
  c.receive({...live(12),replySource:'tool'});
  await tick();
  await tick();
  expect(shown.map(x=>x.body)).toEqual(['Ответ 6','Ответ 7','Ответ 12']);
});

test('чистая лента: включение во время ожидания и возврат обычных уведомлений',async()=>{
  const c=client();
  c.receive(hello(0));
  await tick();
  c.receive(live(1));
  c.receive({type:'experimentalMode',enabled:true});
  await tick();
  expect(shown).toHaveLength(0);
  c.receive({type:'experimentalMode',enabled:false});
  c.receive(live(2));
  await tick();
  expect(shown.map(x=>x.body)).toEqual(['Ответ 2']);
});

test('чистая лента: страница из одних скрытых событий не останавливает синхронизацию',async()=>{
  const c=client();
  c.receive(hello(0));
  await tick();
  c.disconnect();
  reply=after=>after===0
    ? {items:[{...live(1),replySource:'fallback'}],through:1,hasMore:true}
    : {items:[{...live(2),replySource:'tool'}],through:2,hasMore:false};
  c.receive({...hello(2),experimentalMode:true});
  await tick();
  expect(shown.map(x=>x.body)).toEqual(['Ответ 2']);
  expect(commands).toEqual([{type:'replies',after:0},{type:'replies',after:1}]);
});

test('выключение чистого режима догоняет скрытый ответ в двух вкладках без дубля инструмента',async()=>{
  const clients=[client(),client()];
  const tool={...live(2),replySource:'tool'};
  for(const c of clients)c.receive({...hello(0),experimentalMode:true});
  await tick();
  for(const c of clients)c.receive(tool);
  await tick();
  expect(shown.map(x=>x.body)).toEqual(['Ответ 2']);
  reply=()=>({items:[live(1),tool],through:2,hasMore:false});
  for(const c of clients)c.receive({type:'experimentalMode',enabled:false});
  await tick(); await tick();
  expect(shown.map(x=>x.body)).toEqual(['Ответ 2','Ответ 1']);
});

test('после перезапуска обычный режим догоняет пропущенное между страницами чистого режима',async()=>{
  const c=client();
  c.receive(hello(0));
  await tick();
  c.disconnect();
  const tool={...live(3),replySource:'tool'};
  reply=after=>after===0?{items:[],through:2,hasMore:true}:{items:[tool],through:3,hasMore:false};
  c.receive({...hello(3),experimentalMode:true});
  await tick();await tick();
  c.destroy();
  reply=()=>({items:[live(1),live(2),tool],through:3,hasMore:false});
  client().receive(hello(3));
  await tick();await tick();
  expect(shown.map(x=>x.body)).toEqual(['Ответ 3','Ответ 1','Ответ 2']);
});

test('без live в чистом режиме выключение сверяет свежую границу Host',async()=>{
  const c=createReplyNotifications({native:false,hosted:false,open:()=>{},request:async cmd=>{
    if(cmd.type==='replyWatermark')return {replyHost:'A',replyCursor:1};
    if(cmd.type==='replies')return page(1,[1]);
  }});
  clients.push(c);
  c.receive({...hello(0),experimentalMode:true});
  await tick();
  c.receive({type:'experimentalMode',enabled:false});
  await tick();await tick();
  expect(shown.map(x=>x.body)).toEqual(['Ответ 1']);
});

test('после 257 старых ответов возвращается только пропущенное вступление',async()=>{
  const c=client();
  c.receive(hello(0));
  await tick();
  c.disconnect();
  const items=Array.from({length:257},(_,i)=>({...live(i+2),confirmed:true}));
  reply=()=>({items,through:258,hasMore:false});
  c.receive({...hello(258),experimentalMode:true});
  await tick();await tick();
  expect(shown).toHaveLength(257);
  reply=()=>({items:[live(1),...items],through:258,hasMore:false});
  c.receive({type:'experimentalMode',enabled:false});
  await tick();await tick();
  expect(shown).toHaveLength(258);
  expect(shown.at(-1).body).toBe('Ответ 1');
});
