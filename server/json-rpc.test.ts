import { expect, test } from 'bun:test';
import { jsonRpc } from './json-rpc';

function fixture() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({start(value) { controller = value; }});
  const sent: any[] = [], notifications: any[] = [];
  const rpc = jsonRpc(stream, message => sent.push(message), {onMessage: message => notifications.push(message)});
  return {rpc, sent, notifications, reply: (message: object) => controller.enqueue(new TextEncoder().encode(JSON.stringify(message) + '\n')), close: () => controller.close()};
}

test('JSON-RPC сопоставляет ответы вне порядка и передаёт уведомления', async () => {
  const {rpc, sent, notifications, reply, close} = fixture();
  const a = rpc.request('first', {});
  const b = rpc.request('second', {});
  reply({method:'notification', params:{}});
  reply({id:sent[1].id, result:'second'});
  reply({id:sent[0].id, result:'first'});
  expect(await Promise.all([a,b])).toEqual(['first','second']);
  expect(notifications).toEqual([{method:'notification', params:{}}]);
  close(); await rpc.done;
});

test('JSON-RPC отклоняет все ожидающие и новые запросы при EOF', async () => {
  const {rpc, close} = fixture();
  const a = rpc.request('first', {}), b = rpc.request('second', {});
  const results = Promise.allSettled([a,b]);
  close();
  expect((await results).map(result => result.status)).toEqual(['rejected','rejected']);
  await expect(rpc.request('late', {})).rejects.toThrow('stream closed');
});

test('ошибка ответа не закрывает остальные запросы', async () => {
  const {rpc, sent, reply, close} = fixture();
  const a = rpc.request('first', {}), b = rpc.request('second', {});
  const outcomes = Promise.allSettled([a,b]);
  reply({id:sent[0].id, error:{message:'denied'}});
  reply({id:sent[1].id, result:42});
  const [first, second] = await outcomes;
  expect(first.status).toBe('rejected');
  expect((first as PromiseRejectedResult).reason.message).toBe('denied');
  expect(second).toEqual({status:'fulfilled', value:42});
  close(); await rpc.done;
});

test('подтверждение записывается до следующего события из того же чанка', async () => {
  const events: string[] = [];
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({start(value) { controller = value; }});
  const rpc = jsonRpc(stream, () => {}, {onMessage: () => events.push('event')});
  const request = rpc.request('turn/start', {}, () => events.push('accepted'));
  controller.enqueue(new TextEncoder().encode('{"id":1,"result":{}}\n{"method":"event"}\n'));
  await request;
  expect(events).toEqual(['accepted','event']);
  controller.close(); await rpc.done;
});

test('ошибка записи подтверждения отклоняет запрос и завершает транспорт', async () => {
  const {rpc, sent, reply, close} = fixture();
  const request = rpc.request('turn/start', {}, () => { throw new Error('storage failed'); });
  const result = Promise.allSettled([request]);
  reply({id:sent[0].id, result:{}});
  const [outcome] = await result;
  expect(outcome.status).toBe('rejected');
  expect((outcome as PromiseRejectedResult).reason.message).toBe('storage failed');
  expect((await rpc.done).message).toBe('storage failed');
});
