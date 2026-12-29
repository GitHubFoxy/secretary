import { deliveryCaption } from './pending-message.js';
import { test, expect } from 'bun:test';
import { createDelivery, deliveryError } from './delivery.js';

test('сохраняет порядок внутри Session и независимость разных Session', async () => {
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  const requests = [];
  const delivery = createDelivery({request: async value => requests.push(value), fetch: async () => {}, onChange: () => {}, revoke: () => {}});
  const first = delivery.send({id:'1', sessionId:'a', text:'first', images:[{ready}]});
  const second = delivery.send({id:'2', sessionId:'a', text:'second', images:[], immediate:true});
  const third = delivery.send({id:'3', sessionId:'b', text:'third', images:[]});
  await third;
  expect(requests.map(r => r.text)).toEqual(['third']);
  release({frames:[]});
  await Promise.all([first, second]);
  expect(requests.map(r => r.text)).toEqual(['third', 'first', 'second']);
  expect(requests[2].immediate).toBe(true);
});

test('связывает кадры с оригиналами и сохраняет ошибку разрыва для восстановления', async () => {
  const changes = [], revoked = [], requests = [];
  const delivery = createDelivery({request: async value => { requests.push(value); if (value.text === 'failed') throw Object.assign(new Error('lost'), {disconnected:true}); }, fetch: async (url, options) => ({ok:true, json:async () => ({id:options.body.name})}), onChange: items => changes.push(items), revoke: url => revoked.push(url)});
  const images = ['a', 'b'].map(name => ({url:name, ready:Promise.resolve({file:{name}, frames:[{data:name}], description:'Кадры по порядку:'})}));
  await delivery.send({id:'1', sessionId:'a', text:'ok', images});
  expect(requests[0].images.map(f => f.originalId)).toEqual(['a', 'b']);
  expect(requests[0].text).toContain('начиная с изображения 2');
  expect(revoked).toEqual(['a', 'b']);
  await delivery.send({id:'2', sessionId:'a', text:'failed', images:[]});
  expect(changes.at(-1)[0].error).toContain('Проверьте историю');
  expect(delivery.restore('2')).toBeUndefined();
  delivery.discard('2');
  expect(changes.at(-1)).toEqual([]);
});

test('потеря ACK не объявляется подтверждённой ошибкой доставки', () => {
  expect(deliveryError(Object.assign(new Error('offline'), {disconnected:true}))).toContain('Проверьте историю');
  expect(deliveryError(new Error('Речь не распознана'))).toBe('Речь не распознана');
});

test('повтор после потерянного ACK использует тот же payload и не загружает файл снова', async () => {
  const commands = [], uploads = [];
  const delivery = createDelivery({request: async command => {
    commands.push(command);
    if (commands.length === 1) throw Object.assign(new Error('lost'), {disconnected:true});
  }, fetch: async (url, options) => { uploads.push(options.body); return {ok:true, json:async () => ({id:options.body.name})}; }, onChange: () => {}, revoke: () => {}, supportsReceipts: () => true});
  const id = crypto.randomUUID();
  const frames = Array.from({length:20}, (_, i) => ({type:'image/webp', data:String(i)}));
  const images = frames.map(frame => ({ready:Promise.resolve({file:{name:frame.data}, frames:[frame]})}));
  await delivery.send({id, sessionId:1, text:'задача', images});
  await delivery.retry(id);
  expect(commands).toHaveLength(2);
  expect(commands[0]).toEqual(commands[1]);
  expect(commands[0].clientMessageId).toBe(id);
  expect(uploads).toHaveLength(20);
  expect(commands[0].images).toEqual(frames.map(frame => ({...frame, originalId:frame.data})));
});

test('голос и обычные сообщения проходят одну очередь отправки', async () => {
  let ready;
  const requests = [];
  const delivery = createDelivery({request: async command => requests.push(command), fetch: async () => {}, onChange: () => {}, revoke: () => {}});
  const voice = delivery.submit(1, 'voice', () => new Promise(resolve => { ready = resolve; }));
  const text = delivery.send({id:'text', sessionId:1, text:'second', images:[]});
  await delivery.send({id:'other', sessionId:2, text:'other', images:[]});
  expect(requests.map(r => r.text)).toEqual(['other']);
  ready({text:'first', voice:true});
  await Promise.all([voice, text]);
  expect(requests.map(r => r.text)).toEqual(['other','first','second']);
});

test('не повторяет неопределённую отправку через Host без поддержки receipts', async () => {
  let supported = false;
  const sent = [];
  const delivery = createDelivery({request: async (command, timeout) => {
    sent.push(command);
    expect(timeout).toBe(30000);
    throw Object.assign(new Error('timeout'), {uncertain:true});
  }, fetch: async () => {}, onChange: () => {}, revoke: () => {}, supportsReceipts: () => supported});
  await delivery.send({id:'a', sessionId:1, text:'задача', images:[]});
  supported = true;
  await delivery.retry('a');
  expect(sent).toHaveLength(1);
});

test('тайм-аут ACK освобождает очередь следующего сообщения', async () => {
  const sent = [];
  const delivery = createDelivery({request: async (command, timeout) => {
    sent.push(command);
    expect(timeout).toBe(30000);
    if (command.text === 'first') throw Object.assign(new Error('timeout'), {uncertain:true});
  }, fetch: async () => {}, onChange: () => {}, revoke: () => {}});
  await Promise.all([delivery.send({id:'a', sessionId:1, text:'first', images:[]}), delivery.send({id:'b', sessionId:1, text:'second', images:[]})]);
  expect(sent.map(c => c.text)).toEqual(['first','second']);
});

test('ACK оставляет реплику до появления на Host, повтор не отправляет её снова', async () => {
  let items, requests = 0;
  const delivery = createDelivery({request:async () => requests++, onChange:value => items = value, supportsOptimistic:() => true});
  const sending = delivery.send({id:'a', sessionId:1, text:'тест', images:[]});
  expect(items[0].text).toBe('тест');
  await sending;
  expect(items[0]?.acknowledged).toBe(true);
  await delivery.retry('a');
  expect(requests).toBe(1);
  delivery.discard('a');
  expect(items).toEqual([]);
});

test('текст можно отменить только до передачи команды в соединение', async () => {
  const commands = [];
  let release, items;
  const started = Promise.withResolvers();
  const delivery = createDelivery({
    request:command => new Promise(resolve => { commands.push(command); release = resolve; started.resolve(); }),
    onChange:value => items = value,
  });
  const first = delivery.send({id:'a', sessionId:1, text:'первое', images:[]});
  await started.promise;
  const second = delivery.send({id:'b', sessionId:1, text:'второе', images:[]});
  delivery.discard('a');
  delivery.discard('b');
  expect(items.map(item => item.id)).toEqual(['a']);
  release();
  await Promise.all([first, second]);
  expect(commands.map(command => command.text)).toEqual(['первое']);
});

test('подпись меняется только после отправки запроса и подтверждения Host', async () => {
  const started = Promise.withResolvers(), ack = Promise.withResolvers();
  let row;
  const delivery = createDelivery({
    supportsOptimistic: () => true,
    onChange: items => { row = items[0]; },
    request: () => { started.resolve(); return ack.promise; },
  });
  const result = delivery.send({id:'1', sessionId:'a', images:[{ready:Promise.resolve({frames:[]})}]});
  expect(deliveryCaption(row, true)).toBe('Подготовка вложений…');
  await started.promise;
  expect(deliveryCaption(row, true)).toBe('Жду подтверждения…');
  expect(deliveryCaption(row, false)).toBe('Проверю доставку после подключения');
  ack.resolve();
  await result;
  expect(deliveryCaption(row, false)).toBe('Принято сервером');
});

test('повтор запускает обработку заново и сохраняет успешно загруженные оригиналы', async () => {
  const uploads = [], requests = [], changes = [];
  const result = name => ({file:{name}, frames:[{data:name}]});
  const delivery = createDelivery({
    request: async command => requests.push(command),
    fetch: async (_, {body}) => {
      uploads.push(body.name);
      if (body.name === 'b' && uploads.length === 2) return new Response('Нет места', {status:507});
      return Response.json({id:body.name});
    },
    onChange: items => changes.push(items), revoke: () => {},
  });
  await delivery.send({id:'m', sessionId:1, text:'текст', images:[
    {ready:Promise.resolve(result('a'))},
    {name:'b', ready:Promise.resolve({error:'Ошибка чтения'}), prepare:async () => result('b')},
  ]});
  expect(changes.at(-1)[0].error).toContain('Ошибка чтения');
  await delivery.retry('m');
  expect(changes.at(-1)[0].error).toContain('Нет места');
  expect(requests).toHaveLength(0);
  await delivery.retry('m');
  expect(uploads).toEqual(['a','b','b']);
  expect(changes.some(items => items[0]?.uploadedCount === 1)).toBe(true);
  expect(requests[0].images.map(frame => frame.originalId)).toEqual(['a','b']);
  expect(requests[0].text).toBe('текст');
});

test('подготовка фото для голосового комментария не отправляет сообщение и не меняет очередь', async () => {
  const changes = [], requests = [];
  const delivery = createDelivery({
    request: command => requests.push(command), onChange: rows => changes.push(rows),
    fetch: async () => Response.json({id:'photo'}), revoke: () => {},
  });
  const result = await delivery.prepareAttachments({
    text:'Подпись', images:[{ready:Promise.resolve({file:{name:'a.png'}, frames:[{data:'a'}]})}],
  });
  expect(result.text).toBe('Подпись');
  expect(result.images).toEqual([{data:'a', originalId:'photo'}]);
  expect(result.files).toEqual([{id:'photo'}]);
  expect(changes).toEqual([]);
  expect(requests).toEqual([]);
});

test('до hello очередь ждёт, отмена исключает загрузку, голос сохраняет порядок', async () => {
  const commands = [];
  let rows;
  const delivery = createDelivery({ready:false, onChange:items => rows = items,
    request:async command => commands.push(command), fetch:() => { throw Error('upload'); }});
  const id = crypto.randomUUID();
  const first = delivery.send({sessionId:1, id, text:'текст', images:[]});
  const cancelled = delivery.send({sessionId:1, id:'file', images:[{ready:Promise.resolve({frames:[], file:{name:'x'}})}]});
  const voice = delivery.submit(1, 'voice', () => ({text:'голос'}));
  await Bun.sleep(0);
  expect(commands).toEqual([]);
  expect(deliveryCaption(rows[0], false)).toContain('на устройстве');
  delivery.discard('file');
  expect(rows).toHaveLength(1);
  delivery.setReady(true);
  delivery.setReady(true);
  await Promise.all([first, cancelled, voice]);
  expect(commands.map(c => c.clientMessageId)).toEqual([id, 'voice']);
});

test('после обрыва защищённая команда ждёт нового hello и сохраняет UUID', async () => {
  const commands = [], lost = Promise.withResolvers();
  const delivery = createDelivery({supportsReceipts:() => true, onChange:() => {},
    request:async command => {
      commands.push(command);
      if (commands.length === 1) {
        delivery.setReady(false);
        lost.resolve();
        throw Object.assign(Error(), {disconnected:true});
      }
    }});
  const send = delivery.send({id:crypto.randomUUID(), sessionId:1, images:[], text:'раз'});
  await lost.promise;
  await Bun.sleep(0);
  expect(commands).toHaveLength(1);
  delivery.setReady(true);
  await send;
  expect(commands).toEqual([commands[0], commands[0]]);
});

test('после потери ACK новый hello без receipts запрещает автоматический повтор', async () => {
  let receipts = true, count = 0, row;
  const lost = Promise.withResolvers();
  const delivery = createDelivery({
    supportsReceipts:() => receipts,
    onChange:items => { row = items[0]; },
    request:async () => {
      count++;
      delivery.setReady(false);
      lost.resolve();
      throw Object.assign(Error(), {disconnected:true});
    },
  });
  const result = delivery.send({sessionId:1, id:crypto.randomUUID(), text:'раз', images:[]});
  await lost.promise;
  await Bun.sleep(0);
  receipts = false;
  delivery.setReady(true);
  await result;
  expect(count).toBe(1);
  expect(row.uncertain).toBe(true);
  expect(deliveryCaption(row, false)).toContain('Проверьте историю');
});

test('подпись не пропускает распознавание комментария, повтор загрузки использует готовый текст', async () => {
  let calls = 0, uploads = 0;
  const sent = [];
  const delivery = createDelivery({
    request: async command => sent.push(command),
    fetch: async () => ++uploads === 1 ? new Response('сбой', {status:503}) : Response.json({id:'marked'}),
    onChange: () => {}, revoke: () => {},
  });
  const image = {ready:Promise.resolve({file:{name:'marked.png'}, frames:[{data:'red'}]})};
  await delivery.send({id:'comment', sessionId:1, text:'План', images:[image], transcribe:async () => {
    calls++;
    return '[Голосовое 0:02] План\n\nЗдесь вход';
  }});
  expect(sent).toHaveLength(0);
  await delivery.retry('comment');
  expect(calls).toBe(1);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({text:'[Голосовое 0:02] План\n\nЗдесь вход', images:[{data:'red', originalId:'marked'}]});
});

test('удалённый чат получает кадры без загрузки оригиналов, в том числе при повторе', async () => {
  const commands = [], uploads = [];
  const delivery = createDelivery({request: async command => {
    commands.push(command);
    if (commands.length === 1) throw Error('offline');
  }, fetch: async url => uploads.push(url), onChange: () => {}});
  const frames = ['a', 'b'].map(data => ({type:'image/webp', data}));
  const images = frames.map(frame => ({ready:Promise.resolve({file:{name:'image.png'}, frames:[frame]})}));
  await delivery.send({id:'1', sessionId:5, text:'', images, remote:true});
  await delivery.retry('1');
  expect(uploads).toEqual([]);
  expect(commands).toHaveLength(2);
  for (const command of commands) {
    expect(command.images).toEqual(frames);
    expect(command.files).toEqual([]);
  }
});

for (const remote of [false, true]) test(`слишком большой набор фото можно вернуть с подписью без загрузок (remote=${remote})`, async () => {
  const commands = [];
  let pending;
  const delivery = createDelivery({fetch: url => commands.push(url), request: command => commands.push(command), onChange: items => pending = items});
  const data = 'A'.repeat(1600000);
  const images = Array.from({length:20}, () => ({ready:Promise.resolve({file:{name:'a.png'}, frames:[{type:'image/webp', data}]})}));
  await delivery.send({id:'big', sessionId:5, text:'подпись', images, remote});
  expect(commands).toHaveLength(0);
  expect(pending[0].error).toContain('29 МБ');
  const draft = delivery.restore('big');
  expect(draft.images).toHaveLength(20);
  expect(draft.text).toBe('подпись');
});

test('после обрыва только явный отказ Node после проверки квитанции разрешает вернуть фото', async () => {
  for (const nodeImagesRejected of [false, true]) {
    const commands = [], lost = Promise.withResolvers();
    const delivery = createDelivery({supportsReceipts:() => true, onChange:() => {},
      request:async command => {
        commands.push(command);
        if (commands.length === 1) {
          delivery.setReady(false);
          lost.resolve();
          throw Object.assign(Error(), {disconnected:true});
        }
        throw Object.assign(Error('Лимит 4'), {nodeImagesRejected});
      }});
    const id = crypto.randomUUID();
    const images = Array.from({length:20}, (_,i) => ({ready:Promise.resolve({frames:[{data:String(i)}]})}));
    const pending = delivery.send({id, sessionId:1, remote:true, images, text:'подпись'});
    await lost.promise;
    await Bun.sleep(0);
    delivery.setReady(true);
    await pending;
    expect(commands).toEqual([commands[0], commands[0]]);
    const draft = delivery.restore(id);
    if (nodeImagesRejected) {
      expect(draft.text).toBe('подпись');
      expect(draft.images).toHaveLength(20);
    } else expect(draft).toBeUndefined();
  }
});
