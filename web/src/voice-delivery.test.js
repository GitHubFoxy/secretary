import { expect, test } from 'bun:test';
import { createDelivery } from './delivery.js';
import { createVoiceDelivery } from './voice-delivery.js';

const receipt = {type:'callReceipt', id:1, callId:'first', clientMessageId:'phrase'};

function setup() {
  const commands = [], replies = [];
  let call = {callId:'first', controller:new AbortController()};
  let rows = [{id:1, key:'phrase', speech:true, immediate:true, timing:{}, signal:call.controller.signal, transcript:'Привет'}];
  function request(command) {
    commands.push(command);
    if (command.type === 'send') {
      if (command.voice) return Promise.reject({disconnected:true});
      return Promise.resolve();
    }
    const reply = Promise.withResolvers();
    replies.push(reply);
    return reply.promise;
  }
  const delivery = createDelivery({request});
  function send(item) {
    return delivery.submit(item.id, item.key, async () => ({
      text:item.transcript, immediate:item.immediate, voice:item.speech, callId:item.speech ? call.callId : undefined,
    }), null, {live:item.speech});
  }
  const voice = createVoiceDelivery({
    items:() => rows, request, forget:delivery.forget, send,
    update:(key, changes) => { rows = rows.map(row => row.key === key ? {...row, ...changes} : row); },
    discard:item => { rows = rows.filter(row => row.key !== item.key); },
  });
  return {
    voice, commands, replies, get row() { return rows[0]; },
    remove() { rows = []; },
    async disconnect() {
      const original = call;
      const error = await send(rows[0]).catch(error => error);
      original.controller.abort('offline');
      call = {callId:'second', controller:new AbortController()};
      voice.recover('phrase', original, error);
    },
  };
}

test('обрыв после отправки, новый звонок и потеря первой квитанции — проверяем только исходную фразу', async () => {
  const f = setup();
  await f.disconnect();
  expect(f.commands).toHaveLength(1);
  f.voice.setConnected(true);
  await f.voice.retry(f.row);
  expect(f.commands.slice(1)).toEqual([receipt]);
  f.replies[0].reject(new Error('timeout'));
  await Promise.resolve();
  const checking = f.voice.retry(f.row);
  f.replies[1].resolve({received:true});
  await checking;
  expect(f.commands.slice(1)).toEqual([receipt, receipt]);
  expect(f.row).toBeUndefined();
});

test('поздняя квитанция старого соединения не мешает ручной отправке в чат с прежним UUID', async () => {
  const f = setup();
  await f.disconnect();
  f.voice.setConnected(true);
  const old = f.row;
  f.voice.setConnected(false);
  f.voice.setConnected(true);
  f.replies[1].resolve({received:false});
  await Promise.resolve();
  f.replies[0].resolve({received:true});
  await Promise.resolve();
  await f.voice.retry(old);
  expect(f.commands.slice(1)).toEqual([receipt, receipt]);
  expect(f.row.signal).toBeUndefined();
  expect(f.row.timing).toBeUndefined();
  await f.voice.retry(f.row);
  expect(f.commands.slice(3)).toEqual([{type:'send', id:1, clientMessageId:'phrase', text:'Привет', immediate:false, voice:false, callId:undefined}]);
});

test('удаление во время проверки исключает поздний повтор', async () => {
  const f = setup();
  await f.disconnect();
  const old = f.row;
  f.voice.setConnected(true);
  f.remove();
  f.replies[0].resolve({received:false});
  await Promise.resolve();
  await f.voice.retry(old);
  f.voice.setConnected(true);
  expect(f.row).toBeUndefined();
  expect(f.commands.slice(1)).toEqual([receipt]);
});

test('обрыв до отправки сохраняет запись для чата без запроса квитанции', async () => {
  const f = setup();
  const controller = new AbortController();
  controller.abort('offline');
  f.voice.recover('phrase', {controller, callId:'first'}, new Error('offline'));
  f.voice.setConnected(true);
  expect(f.commands).toEqual([]);
  await f.voice.retry(f.row);
  expect(f.commands[0]).toMatchObject({type:'send', voice:false, immediate:false});
});
