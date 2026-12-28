import { expect, test } from 'bun:test';
import { createDelivery } from './delivery.js';
import { retryCancelledPhoto } from './retry-photo.js';

function setup() {
  const values = new Map(), requests = [];
  const storage = {getItem:key => values.get(key), setItem:(key, value) => values.set(key, value)};
  const file = {file:true, id:crypto.randomUUID(), name:'подпись.png', type:'image/png', size:8};
  const source = {
    kind:'cancelled', clientMessageId:crypto.randomUUID(), canRetryPhoto:true, retryPhotoId:crypto.randomUUID(), cursor:23,
    text:'  строка 1\nстрока 2  ', images:[{type:file.type, data:'iVBORw0KGgo=', originalId:file.id}],
    files:[file, {...file, id:crypto.randomUUID(), type:'text/plain', name:'лист.txt'}],
  };
  const makeDelivery = reply => createDelivery({
    supportsReceipts:() => true,
    request(command) { requests.push(command); return reply?.(); },
  });
  const retry = (delivery, row = source, cancelled = () => false) =>
    retryCancelledPhoto(delivery, 'host', 7, row, cancelled, storage);
  return {source, requests, makeDelivery, retry, values};
}

test('двойной клик отправляет фото один раз с новым UUID и исходными вложениями без загрузки', async () => {
  const {source, requests, makeDelivery, retry, values} = setup();
  const ack = Promise.withResolvers();
  const delivery = makeDelivery(() => ack.promise);
  const first = retry(delivery);
  expect(await retry(delivery)).toBe(false);
  expect(requests).toHaveLength(1);
  const {clientMessageId} = requests[0];
  expect(clientMessageId).toMatch(/^[a-f0-9-]{14}4[a-f0-9-]{21}$/);
  expect(clientMessageId).not.toBe(source.clientMessageId);
  expect(requests[0]).toEqual({type:'send', id:7, clientMessageId, text:source.text,
    images:source.images, files:source.files, immediate:false});
  expect([...values.values()]).toEqual([clientMessageId]);
  ack.resolve();
  expect(await first).toBe(true);
  await retry(makeDelivery());
  expect(requests).toHaveLength(1);
});

test('потеря ACK не вызывает автоповтор, явная проверка использует тот же новый UUID', async () => {
  const {source, requests, makeDelivery, retry} = setup();
  source.text = '';
  const delivery = makeDelivery(() => {
    delivery.setReady(false);
    throw Object.assign(new Error('нет связи'), {disconnected:true, dispatched:true});
  });
  await expect(retry(delivery)).rejects.toThrow('нет связи');
  delivery.setReady(true);
  await Promise.resolve();
  expect(requests).toHaveLength(1);
  expect(requests[0].text).toBe('');
  await retry(makeDelivery());
  expect(requests).toEqual([requests[0], requests[0]]);
  expect(requests[0].clientMessageId).not.toBe(source.clientMessageId);
});

test('без подтверждённой отмены фото или при смене чата до отправки запросов нет', async () => {
  const {source, requests, makeDelivery, retry} = setup();
  const delivery = makeDelivery();
  for (const change of [
    {kind:'user'}, {kind:'uncertain'}, {kind:'preparing'}, {kind:'report'}, {kind:'system'},
    {report:{id:5}}, {canRetryPhoto:undefined}, {retryPhotoId:undefined}, {clientMessageId:undefined},
    {images:[]}, {images:[{data:'AA==',video:{time:0}}]},
  ]) await expect(retry(delivery, {...source, ...change})).rejects.toThrow('недоступно');
  let stale = false;
  const pending = retry(delivery, source, () => stale);
  stale = true;
  expect(await pending).toBe(false);
  expect(requests).toHaveLength(0);
});

test('другой клиент получает тот же UUID замены после потери подтверждения', async () => {
  const first = setup(), other = setup();
  await expect(first.retry(first.makeDelivery(() => { throw Error('ACK'); }))).rejects.toThrow();
  await other.retry(other.makeDelivery(), first.source);
  expect(first.requests[0].clientMessageId).toBe(first.source.retryPhotoId);
  expect(other.requests).toEqual(first.requests);
});
