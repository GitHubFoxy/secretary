import { expect, test } from 'bun:test';
import { createConnection } from './connection.js';

test('reconnects with backoff, refreshes on open and never resends a command', async () => {
  const sockets = [], timers = [], calls = [];
  class FakeSocket {
    constructor(url) { this.url = url; this.readyState = 0; sockets.push(this); }
    send(data) { calls.push(JSON.parse(data)); }
    close() { this.readyState = 3; this.onclose?.(); }
    open() { this.readyState = 1; this.onopen(); }
  }
  const c = createConnection({ url:'ws://example/ws', WebSocketImpl:FakeSocket,
    schedule:(fn, delay) => { const t = {fn, delay}; timers.push(t); return t; }, cancel:t => { t.cancelled = true; },
    onOpen:() => c.request({type:'read', id:1, requestId:'r'}).catch(() => {}), onClose:() => {}, onMessage:() => {} });
  c.connect(); await expect(c.request({type:'send'})).rejects.toMatchObject({disconnected:true});
  sockets[0].open(); c.request({type:'send', text:'hello', requestId:'s'}).catch(() => {});
  sockets[0].close(); expect(timers[0].delay).toBe(0);
  timers[0].fn(); sockets[1].close(); expect(timers[1].delay).toBe(1000);
  timers[1].fn(); sockets[2].open();
  expect(calls).toEqual([{type:'read',id:1,requestId:'r'},{type:'send',text:'hello',requestId:'s'},{type:'read',id:1,requestId:'r'}]);
  sockets[2].close(); expect(timers[2].delay).toBe(1000);
  timers[2].fn(); sockets[3].close(); timers[3].fn(); sockets[4].close();
  expect(timers[4].delay).toBe(2000);
  c.stop(); expect(timers[4].cancelled).toBe(true);
});

test('manual reconnect cancels pending timer and does not duplicate sockets', () => {
  const sockets = [], timers = [];
  class FakeSocket { constructor() { this.readyState = 0; sockets.push(this); } close() { this.readyState = 3; this.onclose?.(); } }
  const c = createConnection({url:'ws://test', WebSocketImpl:FakeSocket, schedule:(fn, delay) => { const t = {fn, delay}; timers.push(t); return t; }, cancel:t => t.cancelled = true, onOpen:()=>{}, onClose:()=>{}, onMessage:()=>{}});
  c.connect(); c.connect(); expect(sockets.length).toBe(1);
  sockets[0].close(); expect(timers[0].delay).toBe(1000); c.connect(); expect(timers[0].cancelled).toBe(true); expect(sockets.length).toBe(2);
  c.stop();
});

test('ответ сопоставляется с запросом, остальные сообщения идут дальше, обрыв отклоняет ожидающие', async () => {
  const sockets = [], other = [];
  class FakeSocket { constructor() { this.readyState = 0; sockets.push(this); } send() {} close() { this.readyState = 3; this.onclose?.(); } }
  const c = createConnection({url:'ws://test', WebSocketImpl:FakeSocket, schedule:() => 0, cancel:() => {}, onOpen:()=>{}, onClose:()=>{}, onMessage:m => other.push(m)});
  c.connect(); sockets[0].readyState = 1; sockets[0].onopen();
  const ok = c.request({type:'read', requestId:'a'}), bad = c.request({type:'send', requestId:'b'}), lost = c.request({type:'stop', requestId:'c'});
  expect(c.pending).toBe(true);
  const deliver = m => sockets[0].onmessage({data:JSON.stringify(m)});
  deliver({type:'reply', requestId:'a', value:1}); deliver({type:'error', requestId:'b', message:'нельзя'}); deliver({type:'sessions', sessions:[]});
  expect(await ok).toMatchObject({value:1});
  await expect(bad).rejects.toThrow('нельзя');
  expect(other).toEqual([{type:'sessions', sessions:[]}]);
  sockets[0].close();
  await expect(lost).rejects.toMatchObject({disconnected:true});
  expect(c.pending).toBe(false);
});

test('тайм-аут чтения отклоняет запрос и игнорирует поздний ответ', async () => {
  const sockets = [], timers = [], other = [];
  class FakeSocket { constructor() { this.readyState = 0; sockets.push(this); } send() {} close() { this.readyState = 3; this.onclose?.(); } }
  const c = createConnection({url:'ws://test', WebSocketImpl:FakeSocket, schedule:(fn, delay) => { const t = {fn, delay}; timers.push(t); return t; }, cancel:t => { t.cancelled = true; }, onOpen:()=>{}, onClose:()=>{}, onMessage:m => other.push(m)});
  c.connect(); sockets[0].readyState = 1; sockets[0].onopen();
  const pending = c.request({type:'read', requestId:'late'}, 15000);
  expect(timers[0].delay).toBe(15000);
  timers[0].fn(); await expect(pending).rejects.toThrow('Время ожидания истекло');
  sockets[0].onmessage({data:JSON.stringify({type:'reply', requestId:'late'})});
  expect(other).toEqual([]);
  const next = c.request({type:'read', requestId:'next'}, 15000);
  sockets[0].onmessage({data:JSON.stringify({type:'reply', requestId:'next'})});
  await next; expect(timers[1].cancelled).toBe(true);
  c.stop();
});

test('повтор requestId не заменяет ожидающий запрос', async () => {
  let socket;
  class FakeSocket { constructor() { socket = this; this.readyState = 1; } send() {} close() {} }
  const c = createConnection({url:'ws://test', WebSocketImpl:FakeSocket, onOpen:()=>{}, onClose:()=>{}, onMessage:()=>{}});
  c.connect();
  const first = c.request({type:'read', requestId:'same'});
  await expect(c.request({type:'read', requestId:'same'})).rejects.toThrow('уже выполняется');
  socket.onmessage({data:JSON.stringify({type:'reply', requestId:'same', value:1})});
  expect(await first).toMatchObject({value:1});
  c.stop();
});

test('синхронный сбой отправки освобождает requestId и таймер', async () => {
  let socket, fail = true;
  const timers = [];
  class FakeSocket { constructor() { socket = this; this.readyState = 1; } send() { if (fail) throw new Error('send failed'); } close() {} }
  const c = createConnection({url:'ws://test', WebSocketImpl:FakeSocket, schedule:() => { const timer = {}; timers.push(timer); return timer; }, cancel:timer => { timer.cancelled = true; }, onOpen:()=>{}, onClose:()=>{}, onMessage:()=>{}});
  c.connect();
  await expect(c.request({type:'read', requestId:'same'}, 10)).rejects.toThrow('send failed');
  expect(timers[0].cancelled).toBe(true);
  fail = false;
  const next = c.request({type:'read', requestId:'same'}, 10);
  socket.onmessage({data:JSON.stringify({type:'reply', requestId:'same'})});
  await next;
  c.stop();
});

test('offline rejects pending commands immediately and ignores late socket frames', async () => {
  const sockets = [], events = [];
  class Socket {
    constructor() { this.readyState = 1; sockets.push(this); }
    send() {}
    close() {} // Browser may not finish closing until the network returns.
  }
  const c = createConnection({url:'ws://example', WebSocketImpl:Socket,
    onOpen:()=>{}, onClose:()=>events.push('offline'), onMessage:m=>events.push(m.type)});
  c.connect();
  const pending = c.request({type:'send'});
  c.disconnect();
  await expect(pending).rejects.toMatchObject({disconnected:true});
  c.connect();
  sockets[0].onmessage({data:'{"type":"old"}'});
  sockets[0].onclose();
  sockets[1].onmessage({data:'{"type":"fresh"}'});
  expect(events).toEqual(['offline','fresh']);
  c.stop();
});

test('замена закрывающегося сокета отзывает доступ до подключения нового', () => {
  const events = [];
  class Socket {
    readyState = 2;
    constructor() { events.push('connect'); }
    close() {}
  }
  const c = createConnection({WebSocketImpl:Socket, onClose:() => events.push('reset')});
  c.connect();
  c.connect();
  expect(events).toEqual(['connect','reset','connect']);
});

test('поздний ACK отправки передаётся один раз, старый таймер не затрагивает новый запрос',async()=>{
  let socket, timeout, late=0;
  class Socket { constructor(){socket=this;this.readyState=1;} send(){} close(){} }
  const connection=createConnection({url:'ws://test',WebSocketImpl:Socket,onOpen(){},onClose(){},onMessage(){},
    schedule(fn){timeout=fn; return 1;},cancel(){}});
  connection.connect();
  const result=connection.request({type:'send',requestId:'old'},30,()=>late++);
  timeout();
  await expect(result).rejects.toMatchObject({uncertain:true});
  for(let i=0;i<2;i++) socket.onmessage({data:JSON.stringify({type:'reply',requestId:'old'})});
  expect(late).toBe(1);
  connection.stop();
});
