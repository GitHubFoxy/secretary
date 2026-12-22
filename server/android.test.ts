import { expect, test } from 'bun:test';
import { AndroidActions } from './android';
import { testChat } from './test-fixtures/android-chat';

test('Действие привязано к одному сокету и одноразовому id', async () => {
  const actions = new AndroidActions();
  const args = {target:'telegram', action:'open'};
  const sent:any[] = [];
  const phone = (event:object) => sent.push(event);
  const other = () => {};
  expect(() => actions.run(args)).toThrow();
  actions.register(phone, ['telegram','settings']);
  expect(() => actions.run({...args, target:'settings'})).toThrow();
  expect(() => actions.run({...args, url:'file:///'})).toThrow();
  expect(() => actions.run({...args, action:'tap'})).toThrow();
  expect(() => actions.run(args, other)).toThrow();
  actions.register(other, []);
  expect(() => actions.run(args)).toThrow();
  const result = actions.run(args, phone);
  actions.reply(other, sent[0].id, 'verified');
  actions.reply(phone, 'wrong', 'verified');
  expect(() => actions.run(args, phone)).toThrow();
  actions.reply(phone, sent[0].id, 'blocked');
  expect(await result).toMatchObject({status:'blocked'});
  const next = actions.run(args, phone);
  actions.reply(phone, sent[0].id, 'verified');
  actions.remove(phone);
  expect(await next).toMatchObject({status:'disconnected'});
  expect(sent).toHaveLength(2);
});

test('MCP сверяет регистрацию без выбора устройства по аргументам, повторное включение отзывает старую', async () => {
  const actions = new AndroidActions();
  const events:any[] = [];
  const first = (event:object) => events.push(event);
  const second = (event:object) => events.push(event);
  const args = {action:'scroll_up',target:'telegram'};
  actions.register(first,['telegram']);
  const snapshot = await actions.run({action:'capabilities'}) as any;
  expect(snapshot.access).toMatchObject({permissions:['android.session']});
  expect(snapshot.permission).toBe('AccessibilityService');
  expect(snapshot.access.capabilities).toContain('android.scroll_up');
  expect(snapshot.access.capabilities).toContain('app.telegram');
  expect(snapshot.access.capabilities).not.toContain('app.youtube');
  snapshot.access.capabilities.push('app.youtube');
  snapshot.installed.push('youtube');
  const bound = {...args,registration:snapshot.registration};
  expect(() => actions.run({...bound,target:'youtube'})).toThrow('недоступны');
  expect(() => actions.run({...bound,permissions:['AccessibilityService']})).toThrow();
  expect(() => actions.run({...bound,device:'first'})).toThrow();
  expect(() => actions.run(args)).toThrow('capabilities');
  actions.register(second,['telegram']);
  expect(() => actions.run(bound)).toThrow();
  expect(() => actions.run(bound,second)).toThrow();
  actions.remove(first);
  expect(() => actions.run(bound)).toThrow();
  expect(() => actions.run(args,first)).toThrow();
  expect(events).toHaveLength(0);
  const current = await actions.run({action:'capabilities'}) as any;
  const command = {...args,registration:current.registration};
  const job = actions.run(command);
  expect(events[0]).toMatchObject({...args,type:'android_action'});
  actions.register(second,['telegram']);
  actions.reply(second,events[0].id,'verified');
  expect(await job).toMatchObject({status:'disconnected'});
  expect(() => actions.run(command)).toThrow();
  actions.register(second,null);
  expect(() => actions.run(args,second)).toThrow();
  expect(events).toHaveLength(1);
});

test('нативный отказ и неопределённый результат не становятся успехом. Ошибка транспорта освобождает сокет', async () => {
  const actions = new AndroidActions();
  const args = {target:'youtube', action:'open'};
  let status = 'blocked';
  const phone = (event:any) => {
    if (status === 'error') throw new Error('Ошибка транспорта');
    actions.reply(phone,event.id,status);
  };
  actions.register(phone,['youtube']);
  for (status of ['blocked','unverified','unknown','verified']) {
    expect(await actions.run(args,phone)).toMatchObject({status:status === 'unknown' ? 'unverified' : status});
  }
  status = 'error';
  await expect(actions.run(args,phone)).rejects.toThrow('Ошибка транспорта');
  expect(await actions.run({action:'capabilities'},phone)).toMatchObject({busy:false});
});

const context = [
  {id:'a', name:'Мира Тест', relation:'жене'},
  {id:'b', name:'Лина Пример', relation:'жене'},
  {id:'c', name:'Контакт Тест', relation:'коллеге'},
];
const line = 'напиши жене, буду к семи';

test('«Напиши жене» разрешает неоднозначность внутри текущего контекста и требует отдельного согласия', () => {
  const chat = testChat(context);
  expect(chat.request(line).choices?.map(c => c.id)).toEqual(['a','b']);
  expect(() => chat.select('c')).toThrow();
  const first = chat.select('a');
  const exact = chat.select('b');
  expect(exact).toMatchObject({recipient:'b',name:'Лина Пример',text:'буду к семи'});
  expect(() => chat.decide(first,true)).toThrow();
  const other = testChat([context[1]]);
  other.request(line);
  expect(() => other.decide(exact,true)).toThrow();
  expect(chat.inbox).toEqual([]);
  expect(chat.decide(exact,true)).toBe('recorded');
  expect(() => chat.decide(exact,true)).toThrow();
  expect(chat.inbox).toEqual([{recipient:'b',text:'буду к семи'}]);
  expect(other.inbox).toEqual([]);
});

test('точное согласие нельзя перенести на другую редакцию, отказ, отмену или отозванное право', () => {
  expect(() => testChat([]).request(line)).toThrow();
  const chat = testChat([context[0]]);
  const preview = () => chat.request(line).preview!;
  for (const change of [{recipient:'b'}, {text:'буду к семи!'}, {name:'другое имя'}]) {
    const original = preview();
    expect(() => chat.decide({...original,...change},true)).toThrow('изменились');
    expect(() => chat.decide(original,true)).toThrow();
  }
  const stale = preview();
  chat.request('напиши жене, буду к восьми');
  expect(() => chat.decide(stale,true)).toThrow();
  const declined = preview();
  expect(chat.decide(declined,false)).toBe('declined');
  expect(() => chat.decide(declined,true)).toThrow();
  const cancelled = preview();
  chat.cancel();
  expect(() => chat.decide(cancelled,true)).toThrow();
  const revoked = preview();
  chat.revoke();
  expect(() => chat.decide(revoked,true)).toThrow('недоступны');
  expect(() => chat.decide(revoked,true)).toThrow();
  expect(chat.inbox).toEqual([]);
});

test('HTTP MCP android_action проверяет права текущей регистрации до вызова и передаёт ответ только своего сокета', async () => {
  const { openDatabase } = await import('./database');
  const { Sessions } = await import('./sessions');
  const { serveMcp } = await import('./mcp');
  const db = openDatabase(':memory:');
  const sessions = new Sessions(db, {
    turns:{claude:async () => { throw new Error('Вызов модели запрещён'); }}, onEvent(){}, onChange(){}, checkModel:async () => {},
  });
  sessions.load('/nonexistent');
  const android = new AndroidActions();
  const server = serveMcp(sessions, {android, port:0, root:'/nonexistent', listModels:async () => []});
  const events:any[] = [];
  const phone = (event:any) => {
    events.push(event);
    android.reply(other,event.id,'verified');
    android.reply(phone,event.id,'blocked');
  };
  const other = (event:any) => events.push(event);
  const call = async (args:object) => {
    const res = await fetch(server.url + 'mcp/1', {
      method:'POST',
      headers:{authorization:'Bearer ' + sessions.get(1).context.mcpToken, 'content-type':'application/json'},
      body:JSON.stringify({id:1, jsonrpc:'2.0', method:'tools/call', params:{name:'android_action',arguments:args}}),
    });
    expect(res.status).toBe(200);
    const {result} = await res.json() as any;
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  try {
    android.register(phone,['telegram']);
    const {registration} = await call({action:'capabilities'});
    const args = {action:'open',target:'telegram',registration};
    await expect(call({...args,target:'youtube'})).rejects.toThrow('недоступны');
    await expect(call({...args,access:{permissions:['android.session']}})).rejects.toThrow('Недопустимые');
    expect(events).toHaveLength(0);
    expect(await call(args)).toMatchObject({status:'blocked'});
    android.remove(phone);
    android.register(other,['telegram']);
    await expect(call(args)).rejects.toThrow('capabilities');
    expect(events).toHaveLength(1);
  } finally {
    server.stop(true);
    db.close();
  }
});

test('таймаут не повторяет жест и запоздалый ответ не завершает следующее действие', async () => {
  const android = new AndroidActions();
  const ids:string[] = [];
  const phone = (event:any) => ids.push(event.id);
  android.register(phone,['telegram']);
  const args = {action:'swipe_down',target:'telegram'};
  expect(await android.run(args,phone)).toMatchObject({status:'timeout'});
  expect(ids).toHaveLength(1);
  const next = android.run(args,phone);
  android.reply(phone,ids[0],'verified');
  android.reply(phone,ids[1],'blocked');
  expect(await next).toMatchObject({status:'blocked'});
}, 10000);
