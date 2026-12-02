import { expect, test } from 'bun:test';
import { jsonRpc } from './json-rpc';

function fixture() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({start(value) { controller = value; }});
  const sent: any[] = [], notifications: any[] = [];
  const rpc = jsonRpc(stream, message => sent.push(message), message => notifications.push(message));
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
  const error = expect(a).rejects.toThrow('denied');
  reply({id:sent[0].id, error:{message:'denied'}});
  reply({id:sent[1].id, result:42});
  await error;
  expect(await b).toBe(42);
  close(); await rpc.done;
});
