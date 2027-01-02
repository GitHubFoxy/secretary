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

test('discard aborts active uploads without sending, reviving the row or blocking the next item', async () => {
  let signal, rows;
  const started = Promise.withResolvers();
  const calls = [];
  const delivery = createDelivery({
    onChange:items => rows = items,
    request:async cmd => calls.push(cmd.clientMessageId),
    fetch:(_, opts) => new Promise((_,reject) => {
      signal = opts.signal;
      signal.addEventListener('abort', () => reject(signal.reason));
      started.resolve();
    }),
  });
  const image = {ready:Promise.resolve({file:{name:'example.mp4'},frames:[]})};
  const upload = delivery.send({sessionId:1,id:'clip',images:[image]});
  await started.promise;
  delivery.discard('clip');
  expect(signal.aborted).toBe(true);
  await upload;
  expect(rows).toEqual([]);
  await delivery.send({sessionId:1,id:'next',images:[],text:'OK'});
  expect(calls).toEqual(['next']);
});

test('discard while decoding does not hold up the next message or upload late frames', async () => {
  const calls = [], frame = Promise.withResolvers();
  const delivery = createDelivery({onChange:() => {}, request:async cmd => calls.push(cmd.clientMessageId),
    fetch:async () => calls.push('upload')});
  const first = delivery.send({sessionId:1,id:'a',images:[{ready:frame.promise}]});
  delivery.discard('a');
  await delivery.send({sessionId:1,id:'b',images:[],text:'OK'});
  await first;
  frame.resolve({file:{name:'late'},frames:[]});
  await new Promise(setImmediate);
  expect(calls).toEqual(['b']);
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

test('потерянный ACK не задерживает защищённую серию и не подтверждает её первый элемент', async () => {
  const ack = Promise.withResolvers();
  let items;
  const sent = [];
  const delivery = createDelivery({
    supportsReceipts:()=>true, supportsOptimistic:()=>true,
    onChange:value=>items=value,
    request:command=>{
      sent.push(command.text);
      if (command.text === 'раз') return ack.promise;
      return Promise.resolve();
    },
  });
  const series = ['раз','два','три','четыре'].map(text =>
    delivery.send({sessionId:1,id:crypto.randomUUID(),text,images:[]}));
  await Bun.sleep(0);
  expect(sent).toEqual(['раз','два','три','четыре']);
  expect(items[0].dispatching).toBe(true);
  expect(items.slice(1).every(item=>item.acknowledged)).toBe(true);
  ack.resolve();
  await Promise.all(series);
  expect(items.every(item=>item.acknowledged)).toBe(true);
});

test('ответ из карточки без ACK не блокирует следующее сообщение владельца', async () => {
  const ack = Promise.withResolvers();
  const sent = [];
  const delivery = createDelivery({
    supportsReceipts: () => true,
    onChange() {},
    request(command) {
      sent.push(command.text);
      if (sent.length === 1) return ack.promise;
      return Promise.resolve();
    },
  });
  const answer = delivery.submit(1, crypto.randomUUID(), () => ({text:'ответ', mode:'steer', immediate:false}));
  const next = delivery.send({sessionId:1, id:crypto.randomUUID(), text:'следующее', images:[]});
  await Bun.sleep(0);
  expect(sent).toEqual(['ответ','следующее']);
  ack.resolve();
  await Promise.all([answer, next]);
});

test('HTTP теряет ответ при живом WS, повтор сохраняет ключи, порядок и подпись', async () => {
  const keys = [], commands = [];
  let row;
  const delivery = createDelivery({uploadScope:()=>'account', request:async cmd=>commands.push(cmd),
    onChange:items=>row=items[0], revoke(){}, fetch:async (_, {headers,body})=>{
      if (!body) return new Response(null,{status:204});
      if (body.name==='b.png') {
        keys.push(headers['X-Upload-Id']);
        if (keys.length<3) throw new TypeError('Failed to fetch');
      }
      return Response.json({file:true,id:body.name,name:body.name,size:body.size,type:body.type});
    }});
  const images = ['a.png','b.png'].map(name=>({ready:Promise.resolve({file:new File(['png'],name,{type:'image/png'}),frames:[{data:name}]})}));
  await delivery.send({sessionId:1,id:'msg',text:'подпись',images});
  expect(keys.length).toBe(2);
  expect(row.error).toContain('Повторить');
  expect(commands).toHaveLength(0);
  await Promise.all([delivery.retry('msg'),delivery.retry('msg')]);
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual(Array(3).fill(keys[0]));
  expect(commands).toHaveLength(1);
  expect(commands[0].text).toBe('подпись');
  expect(commands[0].files.map(f=>f.id)).toEqual(['a.png','b.png']);
});

test('после загрузки отзыв доступа блокирует WS, повтор не загружает оригинал', async () => {
  let allowed = false, uploads = 0, row;
  const commands = [];
  const delivery = createDelivery({uploadScope:()=>'a', request:async cmd=>commands.push(cmd),
    onChange:items=>row=items[0], revoke(){}, fetch:async (_, {method})=>{
      if (method==='HEAD') return new Response(null,{status:allowed?204:403});
      uploads++;
      return Response.json({file:true,id:'original',size:3});
    }});
  await delivery.send({sessionId:1,id:'m',text:'подпись',images:[
    {ready:Promise.resolve({file:new File(['png'],'test.png'),frames:[]})},
  ]});
  expect(row.error).toContain('доступ');
  expect(commands).toHaveLength(0);
  allowed=true;
  await delivery.retry('m');
  expect(uploads).toBe(1);
  expect(commands[0].id).toBe(1);
});

test('отмена во время сбоя исключает фоновый повтор и отправку', async () => {
  let uploads=0, sends=0;
  const delivery=createDelivery({uploadScope:()=>'a', request:async()=>sends++, revoke(){}, onChange(){},
    fetch:async()=>{ uploads++; delivery.discard('m'); throw new TypeError('Failed to fetch'); }});
  await delivery.send({sessionId:1,id:'m',text:'подпись',images:[
    {ready:Promise.resolve({file:new File(['png'],'test.png'),frames:[]})},
  ]});
  expect([uploads,sends]).toEqual([1,0]);
});

test('потерянный ACK вложения не переходит к другому аккаунту при reconnect', async () => {
  let scope='first', sends=0, checks=0, row;
  const delivery=createDelivery({uploadScope:()=>scope, supportsReceipts:()=>true, revoke(){},
    onChange:items=>row=items[0], fetch:async (_, {method})=>{
      if (method==='HEAD') { checks++; return new Response(null,{status:204}); }
      return Response.json({file:true,id:'original',size:3});
    },
    request:async()=>{
      sends++;
      delivery.setReady(false);
      setTimeout(()=>{ scope='second'; delivery.setReady(true); },0);
      throw Object.assign(Error(),{disconnected:true});
    }});
  await delivery.send({sessionId:1,id:'m',text:'подпись',images:[
    {ready:Promise.resolve({file:new File(['png'],'test.png'),frames:[]})},
  ]});
  expect(row.uncertain).toBe(true);
  expect([sends,checks]).toEqual([1,1]);
});

for (const disconnect of [false,true]) test('после потери ACK только сверка Host, reconnect='+disconnect, async()=>{
  const commands=[], lookups=[];
  let rows;
  const delivery=createDelivery({supportsReceipts:()=>true, supportsOptimistic:()=>true, onChange:r=>rows=r, revoke(){},
    lookup:async(...args)=>{lookups.push(args);return true;},
    request:async cmd=>{
      commands.push(cmd);
      if (disconnect) {
        delivery.setReady(false);
        setTimeout(()=>delivery.setReady(true),0);
      }
      throw Object.assign(Error(),disconnect?{disconnected:true}:{uncertain:true});
    }});
  await delivery.send({sessionId:1,id:'original',text:'не повторять',images:[]});
  expect(commands).toHaveLength(1);
  expect(lookups).toEqual([[1,'original']]);
  expect(rows).toEqual([]);
});

test('нет квитанции — сохраняет сообщение и проверяет заново при reconnect без send',async()=>{
  let received=false, sends=0, items;
  const delivery=createDelivery({supportsReceipts:()=>true, onChange:rows=>items=rows, revoke(){},
    lookup:async()=>received,
    request:async()=>{sends++;throw Object.assign(Error(),{uncertain:true});}});
  await delivery.send({sessionId:1,id:'original',text:'оставить',images:[]});
  expect(items[0]).toMatchObject({uncertain:true,text:'оставить'});
  received=true;
  delivery.setReady(false);
  delivery.setReady(true);
  await Bun.sleep(0);
  expect(items).toEqual([]);
  expect(sends).toBe(1);
});

function recovery({lookup,request,head,delays=[15,25,40],scope=()=>'owner'}) {
  let items, uploads=0;
  const delivery=createDelivery({lookup,request,delays,recoveryScope:scope,uploadScope:scope,
    fetch:async(_,opts)=>{
      if(opts.method==='HEAD') return head?.() ?? new Response(null,{status:204});
      uploads++;
      return Response.json({file:true,id:'original',size:3});
    },
    supportsReceipts:()=>true,onChange:rows=>items=rows,revoke(){}});
  return {delivery,items:()=>items,uploads:()=>uploads};
}

test('отрицательная квитанция после задержки допускает только тот же payload и ключ',async()=>{
  const commands=[], ack=Promise.withResolvers();
  const {delivery,uploads}=recovery({lookup:async()=>false,request:async command=>{
    commands.push(command);
    if(commands.length===1) throw Object.assign(Error(),{uncertain:true});
    ack.resolve();
  }});
  await delivery.send({sessionId:1,id:'original',text:'точная подпись',images:[
    {ready:Promise.resolve({file:new File(['png'],'test.png'),frames:[{data:'image'}]})},
  ]});
  expect(commands).toHaveLength(1);
  await ack.promise;
  expect(commands).toHaveLength(2);
  expect(commands[1]).toEqual(commands[0]);
  expect(uploads()).toBe(1);
});

for (const source of ['history','focus','late']) test('подтверждение отменяет таймер без дубля — '+source,async()=>{
  let received=false, sends=0, late;
  const {delivery,items}=recovery({lookup:async()=>received,request:async(_,timeout,callback)=>{
    sends++; late=callback; throw Object.assign(Error(),{uncertain:true});
  }});
  await delivery.send({sessionId:1,id:'m',text:'сообщение',images:[]});
  expect(items()[0]).toMatchObject({checking:true,error:'',cancellable:false});
  expect(deliveryCaption(items()[0],true)).toContain('Проверяю');
  if(source==='history') delivery.confirm(1,'m');
  if(source==='focus') {received=true; delivery.wake();}
  if(source==='late') late();
  await Bun.sleep(65);
  expect(items()).toEqual([]);
  expect(sends).toBe(1);
});

test('недоступная сверка не разрешает повтор и после backoff возвращает ошибку',async()=>{
  let sends=0;
  const {delivery,items}=recovery({lookup:async()=>{throw Error('offline');},delays:[5,10],
    request:async()=>{sends++;throw Object.assign(Error(),{uncertain:true});}});
  await delivery.send({sessionId:1,id:'m',text:'подпись',images:[]});
  const until=Date.now()+2000;
  while (!items()[0].error && Date.now()<until) await Bun.sleep(10);
  expect(items()[0].error).toContain('Host');
  expect(items()[0].text).toBe('подпись');
  expect(sends).toBe(1);
});

test('после перезапуска сверяет только ID своего Host, не воспроизводит команду из хранилища',async()=>{
  const descriptor=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  const storage=Object.create(null);
  Object.defineProperties(storage,{
    setItem:{value:(k,v)=>storage[k]=v},removeItem:{value:k=>delete storage[k]},getItem:{value:k=>storage[k]},
  });
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:storage});
  try {
    const {receiptChecks}=await import('./receipt-checks.js');
    const seen=[],confirmed=[];
    const create=owner=>receiptChecks({scope:()=>owner,lookup:async(session,id)=>{seen.push([session,id]);return true;},
      confirm:(session,id)=>confirmed.push([session,id]),retry:()=>{throw Error('unexpected resend');}});
    create('host-a').track(1,'id-a');
    create('host-b').wake();
    expect(seen).toEqual([]);
    create('host-a').wake();
    await Bun.sleep(0);
    expect(seen).toEqual([[1,'id-a']]);
    expect(confirmed).toEqual(seen);
    expect(Object.keys(storage)).toEqual([]);
  } finally {
    if(descriptor) Object.defineProperty(globalThis,'localStorage',descriptor);
    else delete globalThis.localStorage;
  }
});

test('открытый WS без первого ACK освобождается по квитанции до таймаута, без reconnect', async()=>{
  const {createConnection}=await import('./connection.js');
  const sent=[], requests=[], timers=[];
  let socket;
  class Socket {
    constructor(){socket=this;this.readyState=1;}
    send(data){
      const cmd=JSON.parse(data);
      requests.push(cmd);
      if (cmd.type==='send' && sent.push(cmd.clientMessageId)===1) return;
      queueMicrotask(()=>this.onmessage({data:JSON.stringify({type:'reply',requestId:cmd.requestId,received:true})}));
    }
    close(){}
  }
  const connection=createConnection({url:'ws://example.invalid',WebSocketImpl:Socket,onClose(){},onMessage(){},
    schedule(fn){const timer={fn};timers.push(timer);return timer;},cancel(t){t.cancelled=true;}});
  connection.connect();
  const delivery=createDelivery({request:connection.request,confirmRequest:connection.confirmSend,
    recoveryScope:()=>'host-device',uploadScope:()=>'device',supportsReceipts:()=>true,delays:[5,10],
    lookup:async(id,clientMessageId)=>(await connection.request({type:'messageReceipt',id,clientMessageId})).received,
    onChange(){},revoke(){}});
  const send=id=>delivery.send({sessionId:1,id,text:id,images:[]});
  const batch=Promise.all([send('a'),send('b')]);
  const until=Date.now()+1500;
  while (sent.length<2 && Date.now()<until) await Bun.sleep(10);
  expect(sent).toEqual(['a','b']);
  await batch;
  expect(requests.map(m=>m.type)).toEqual(['send','send','messageReceipt']);
  expect(timers[0].cancelled).toBe(true);
  timers[0].fn();
  socket.onmessage({data:JSON.stringify({type:'reply',requestId:requests[0].requestId})});
  expect(connection.pending).toBe(false);
  expect(sent).toEqual(['a','b']);
  connection.stop();
});

test('после разрыва WS новый ввод не обгоняет потерянное сообщение той же Session', async()=>{
  const writes=[], stored=[];
  const {delivery}=recovery({lookup:async()=>false,request:async command=>{
    writes.push(command.text);
    if(writes.length===1) {
      delivery.setReady(false);
      throw Object.assign(Error(),{disconnected:true});
    }
    stored.push(command.text);
  }});
  const send=(text,sessionId=1)=>delivery.send({sessionId,id:crypto.randomUUID(),text,images:[]});
  await send('первое');
  const next=send('второе');
  const other=send('другой чат',2);
  delivery.setReady(true);
  await other;
  expect(stored).toEqual(['другой чат']);
  await next;
  expect(stored).toEqual(['другой чат','первое','второе']);
  expect(writes).toEqual(['первое','другой чат','первое','второе']);
});

test('после потери двух записей WS их повторы сохраняют FIFO перед новым вводом', async()=>{
  const writes=[], lost=Promise.withResolvers(), dispatched=Promise.withResolvers();
  const {delivery}=recovery({lookup:async()=>false,request:async command=>{
    writes.push(command.text);
    if(writes.length===2) dispatched.resolve();
    if(writes.length<=2) return lost.promise;
  }});
  const send=text=>delivery.send({sessionId:1,id:crypto.randomUUID(),text,images:[]});
  const pending=Promise.all([send('a'),send('b')]);
  await dispatched.promise;
  delivery.setReady(false);
  lost.reject(Object.assign(Error(),{disconnected:true}));
  await pending;
  const next=send('c');
  delivery.setReady(true);
  await next;
  expect(writes).toEqual(['a','b','a','b','c']);
});

test('разрыв WS во время HEAD фото сохраняет порядок с повтором текста',async()=>{
  const writes=[], lost=Promise.withResolvers(), checking=Promise.withResolvers(), checked=Promise.withResolvers();
  const {delivery,uploads}=recovery({lookup:async()=>false,
    head:()=>{ checking.resolve(); return checked.promise; },
    request:async command=>{
      writes.push(command.text);
      if(writes.length===1) return lost.promise;
    }});
  const first=delivery.send({sessionId:1,id:'a',text:'текст',images:[]});
  const photo=delivery.send({sessionId:1,id:'b',text:'фото',images:[
    {ready:Promise.resolve({file:new File(['png'],'test.png'),frames:[{data:'image'}]})},
  ]});
  await checking.promise;
  delivery.setReady(false);
  lost.reject(Object.assign(Error(),{disconnected:true}));
  await first;
  delivery.setReady(true);
  checked.resolve(new Response(null,{status:204}));
  await photo;
  expect(writes).toEqual(['текст','текст','фото']);
  expect(uploads()).toBe(1);
});

function uploadFixture(post,scope='device') {
  const posts=[], commands=[], access={scope,host:'one'};
  let rows;
  const delivery=createDelivery({uploadScope:()=>access.scope,uploadHost:()=>access.host,
    onChange:items=>rows=items,revoke(){},request:async cmd=>commands.push(cmd),
    fetch:async(_,opts)=>{
      if(opts.method==='HEAD') return new Response(null,{status:204});
      posts.push({key:opts.headers['X-Upload-Id'],name:opts.body.name,time:Date.now()});
      return post(opts,posts.length) ?? Response.json({file:true,id:opts.body.name,size:3});
    }});
  const send=(names=['b'])=>delivery.send({sessionId:1,id:'original',text:'подпись',images:names.map(name=>({
    ready:Promise.resolve({file:new File(['png'],name),frames:[]}),
  }))});
  return {send,delivery,posts,commands,access,row:()=>rows[0]};
}

for(const retry of ['1','Mon, 01 Jan 2024 00:00:01 GMT']) test('503 сохраняет ключи и ждёт Retry-After '+retry,async()=>{
  let failed=false;
  const {send,posts,commands}=uploadFixture(({body})=>{
    if(body.name==='b' && !failed) {
      failed=true;
      return new Response(null,{status:503,headers:{'Retry-After':retry,Date:'Mon, 01 Jan 2024 00:00:00 GMT'}});
    }
  });
  await send(['a','b']);
  expect(posts.map(p=>p.name)).toEqual(['a','b','b']);
  expect(posts[2].key).toBeTruthy();
  expect(posts[2].key).toBe(posts[1].key);
  expect(posts[2].time-posts[1].time).toBeGreaterThanOrEqual(1000);
  expect(commands).toHaveLength(1);
  expect(commands[0].clientMessageId).toBe('original');
  expect(commands[0].files.map(f=>f.id)).toEqual(['a','b']);
});

test('частичная загрузка сообщает общий прогресс и сохраняет оригинал при повторе', async () => {
  const {delivery, posts} = uploadFixture(({body}, n) => {
    if (body.name === 'b' && n === 2) return new Response(null, {status:400});
  });
  const sent = {images:['a','b'].map(name => ({ready:Promise.resolve({file:new File(['png'],name), frames:[]})}))};
  const counts = [];
  const progress = state => counts.push(state.uploadedCount);
  await expect(delivery.prepareAttachments(sent, progress)).rejects.toThrow();
  expect(counts.at(-1)).toBe(1);
  const result = await delivery.prepareAttachments(sent, progress);
  expect(counts.at(-1)).toBe(2);
  expect(posts.map(p=>p.name)).toEqual(['a','b','b']);
  expect(result.files.map(file=>file.id)).toEqual(['a','b']);
});

test('постоянный 503 ограничен, ручное восстановление не загружает успешный файл',async()=>{
  let busy=true;
  const {send,posts,commands,row,delivery}=uploadFixture(({body})=>{
    if(busy && body.name==='b') return new Response(null,{status:503});
  });
  await send(['a','b']);
  expect(posts.map(p=>p.name)).toEqual(['a','b','b','b']);
  expect(row().error).toContain('позже');
  expect(commands).toHaveLength(0);
  busy=false;
  await delivery.retry('original');
  expect(posts.map(p=>p.name)).toEqual(['a','b','b','b','b']);
  expect(new Set(posts.map(p=>p.key)).size).toBe(2);
  expect(commands.map(c=>c.clientMessageId)).toEqual(['original']);
});

test('длинный Retry-After сохраняет вложение и не обходится кнопкой повтора',async()=>{
  const {send,posts,commands,row,delivery}=uploadFixture(()=>new Response(null,{status:503,headers:{'Retry-After':'60'}}));
  await send();
  await delivery.retry('original');
  expect(posts).toHaveLength(1);
  expect(commands).toHaveLength(0);
  expect(row().images[0].retryAt).toBeGreaterThan(posts[0].time+59000);
  expect(delivery.restore('original').text).toBe('подпись');
});

for(const status of [401,403,503]) test('нет автоповтора при отказе доступа или без scope '+status,async()=>{
  const {send,posts,commands,row}=uploadFixture(()=>new Response(null,{status}),status===503?null:'device');
  await send();
  expect(posts).toHaveLength(1);
  expect(commands).toHaveLength(0);
  expect(row().error).toBeTruthy();
});

for(const field of ['host','scope']) test('смена '+field+' во время 503 блокирует повтор',async()=>{
  const {send,delivery,posts,commands,access}=uploadFixture(()=>{
    access[field]='changed';
    return new Response(null,{status:503});
  });
  await send();
  await delivery.retry('original');
  expect(posts).toHaveLength(1);
  expect(commands).toHaveLength(0);
});

for(const active of [true,false]) test('отмена останавливает POST или ожидание 503, активен='+active,async()=>{
  const started=Promise.withResolvers();
  let signal;
  const {send,delivery,posts,commands,row}=uploadFixture(opts=>{
    signal=opts.signal;
    started.resolve();
    if(active) return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));
    return new Response(null,{status:503,headers:{'Retry-After':'4'}});
  });
  const result=send();
  await started.promise;
  await Bun.sleep(10);
  delivery.discard('original');
  await result;
  expect(signal.aborted).toBe(true);
  expect(row()).toBeUndefined();
  expect(posts).toHaveLength(1);
  expect(commands).toHaveLength(0);
},1500);

test('отказ в доступе запрещает и ожидающий повтор соседнего файла',async()=>{
  const {send,posts,commands}=uploadFixture(({body})=>new Response(null,{status:body.name==='a'?503:403}));
  await send(['a','b']);
  expect(posts.map(p=>p.name)).toEqual(['a','b']);
  expect(commands).toHaveLength(0);
});

test('удаление голосового комментария во время 503 прерывает ожидание фото даже при reconnect',async()=>{
  const started=Promise.withResolvers();
  let cancelled=false;
  const {delivery,posts,commands}=uploadFixture(()=>{
    started.resolve();
    return new Response(null,{status:503,headers:{'Retry-After':'4'}});
  });
  const sent={text:'голос',images:[{ready:Promise.resolve({file:new File(['png'],'photo'),frames:[]})}]};
  const result=delivery.submit(1,'voice',signal=>
    delivery.prepareAttachments(sent,undefined,()=>cancelled,signal),undefined,{cancelled:()=>cancelled});
  await started.promise;
  await Bun.sleep(10);
  delivery.setReady(false);
  delivery.forget('voice');
  cancelled=true;
  delivery.setReady(true);
  expect(await result).toBe(false);
  expect(posts).toHaveLength(1);
  expect(commands).toHaveLength(0);
},1500);

test('Android v3 не переносит согласие в повтор после потери ACK и в очередь отправки', async () => {
  const frames = [];
  const delivery = createDelivery({onChange(){}, supportsReceipts:()=>true, request:async frame => {
    frames.push(frame);
    if (frames.length === 1) {
      delivery.setReady(false);
      setTimeout(() => delivery.setReady(true), 0);
      throw Object.assign(Error('offline'), {disconnected:true});
    }
  }});
  const send = id => delivery.send({id,sessionId:1,text:'Каталог',images:[]}, 'original');
  await Promise.all([send('a'), send('b')]);
  expect(frames.map(f => [f.clientMessageId,f.androidRegistration])).toEqual([
    ['a','original'], ['a',undefined], ['b',undefined],
  ]);
});

test('Android v4 не переносит согласие на новый сокет при переподключении до записи текста',async()=>{
  const frames=[];
  const delivery=createDelivery({onChange(){},supportsReceipts:()=>true,request:async frame=>frames.push(frame)});
  const first=delivery.send({id:'first',sessionId:1,text:'Текст',images:[]},'phone');
  delivery.setReady(false);
  delivery.setReady(true);
  await first;
  await delivery.send({id:'direct',sessionId:1,text:'Задача',images:[]},'fresh');
  expect(frames.map(f=>[f.clientMessageId,f.androidRegistration])).toEqual([['first',undefined],['direct','fresh']]);
});

test('после reload исчерпание проверок видно только в своём scope, без повтора команды', async()=>{
  const descriptor=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  const storage=Object.create(null);
  Object.defineProperties(storage,{
    removeItem:{value:k=>delete storage[k]},getItem:{value:k=>storage[k]},
  });
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:storage});
  try {
    let owner='a', rows=[], received=false, calls=0;
    const stale=Promise.withResolvers();
    const sends=[];
    const key='delivery-check:a:m';
    storage[key]=JSON.stringify([7,Date.now()]);
    storage['delivery-check:b:m']=JSON.stringify([9,Date.now()]);
    const delivery=createDelivery({recoveryScope:()=>owner,supportsReceipts:()=>true,
      lookup:async()=>{calls++;return owner==='b' ? stale.promise : received;},delays:[1,1],
      request:cmd=>sends.push(cmd), onRestored:items=>rows=items});
    delivery.wake();
    for(let i=0;i<50 && calls<3;i++) await Bun.sleep(5);
    expect(calls).toBe(3);
    expect(rows).toEqual([{session:7,id:'m',stopped:true}]);
    delivery.wake();
    delivery.wake();
    await Bun.sleep(0);
    expect(rows).toHaveLength(1);
    delivery.dismissRestored(9,'m');
    expect(rows).toHaveLength(1);
    owner='b';
    delivery.wake();
    expect(rows).toEqual([{session:9,id:'m',stopped:false}]);
    delivery.dismissRestored(9,'m');
    await Bun.sleep(5);
    expect(rows).toEqual([]);
    expect(Object.keys(storage)).toEqual([key]);
    owner='a';
    delivery.wake();
    for(let i=0;i<50 && !rows[0]?.stopped;i++) await Bun.sleep(5);
    expect(rows[0].stopped).toBe(true);
    stale.resolve(true);
    await Bun.sleep(0);
    expect(rows).toEqual([{session:7,id:'m',stopped:true}]);
    expect(Object.keys(storage)).toEqual([key]);
    received=true;
    delivery.wake();
    await Bun.sleep(0);
    expect(rows).toEqual([]);
    expect(Object.keys(storage)).toEqual([]);
    expect(sends).toEqual([]);
  } finally {
    if(descriptor) Object.defineProperty(globalThis,'localStorage',descriptor);
    else delete globalThis.localStorage;
  }
});

test('смена сокета до первого dispatch удаляет разрешение телефона', async()=>{
  const frames=[], prepared=Promise.withResolvers();
  const client=createDelivery({request:async frame=>frames.push(frame)});
  const pending=client.submit(1,'id',()=>prepared.promise,null,{androidRegistration:'old'});
  client.setReady(false);
  client.setReady(true);
  prepared.resolve({text:'Открой на телефоне'});
  await pending;
  expect(frames).toHaveLength(1);
  expect(frames[0].androidRegistration).toBeUndefined();
});
