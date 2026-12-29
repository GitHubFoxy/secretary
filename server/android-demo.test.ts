import {expect, test} from 'bun:test';
import {AndroidActions} from './android';

const target = 'rostics_demo';
const search = {id:'search',label:'Поиск',actions:['input']};
const coupon = {id:'coupon',label:'Острый купон',actions:['click']};
const snapshot = () => ({screen:crypto.randomUUID(),elements:[search,coupon]});

function setup() {
  const host = new AndroidActions();
  const events:any[] = [];
  const phone = (event:object) => events.push(event);
  const controller = new AbortController();
  const session:{androidTurn?:AbortSignal} = {androidTurn:controller.signal};
  host.register(phone,[target,'telegram'],2);
  const capabilities = () => host.run({action:'capabilities'},undefined,session) as any;
  const {registration} = capabilities();
  const run = (action:string,fields = {}) => host.run({action,target,registration,...fields},undefined,session);
  const reply = (data:object = {},status = 'verified') => host.reply(phone,events.at(-1).id,status,data);
  return {host,events,phone,session,controller,capabilities,registration,run,reply};
}

test('demo требует v2, текстовый MCP, разрешённое приложение и точный набор полей', () => {
  const {host,phone,events,session,run,registration,capabilities} = setup();
  const args = {target,action:'inspect',registration};
  expect(() => host.run(args,phone,session)).toThrow();
  expect(() => host.run(args)).toThrow();
  expect(JSON.stringify(host.run({action:'capabilities'},phone))).not.toContain(target);
  for (const [action,extra] of [
    ['swipe_down',{}], ['inspect',{screen:crypto.randomUUID()}], ['open',{text:'abc'}],
    ['back',{}], ['scroll_up',{}], ['click',{element:'coupon'}], ['input',{text:'соус'}],
    ['inspect',{target:'telegram'}], ['open',{target:'telegram',element:'x'}],
    ['inspect',{shell:'id'}], ['open',{target:'ru.scrtrbot.coupons'}],
  ] as const) expect(() => run(action,extra)).toThrow();
  for (const protocol of ['2',0,3,null]) {
    expect(() => host.register(phone,[target],protocol)).toThrow();
    expect(capabilities().available).toBe(false);
  }
  for (const apps of [[target,target],[target,'settings']]) expect(() => host.register(phone,apps,2)).toThrow();
  host.register(phone,[target,'telegram']);
  expect(capabilities().installed).toEqual(['telegram']);
  expect(() => run('inspect',{registration:capabilities().registration})).toThrow();
  expect(events).toHaveLength(0);
});

test('элементы, текст и одноразовый screen проверяются до отправки, в том числе при гонке и отказе', async () => {
  const {events,run,reply} = setup();
  const first = snapshot();
  const inspect = run('inspect');
  reply(first);
  expect(await inspect).toMatchObject(first);
  const {screen} = first;
  for (const text of ['','  ','а'.repeat(41),'код 123','a\nb','x;id','a\u200bb',null,7])
    expect(() => run('input',{screen,element:'search',text})).toThrow();
  for (const element of ['missing','search','coupon ',null]) expect(() => run('click',{screen,element})).toThrow();
  expect(() => run('input',{screen,element:'coupon',text:'соус'})).toThrow();
  expect(() => run('back',{screen:crypto.randomUUID()})).toThrow();
  const fields = {screen,element:'search',text:'сырный соус'};
  const input = run('input',fields);
  expect(events).toHaveLength(2);
  expect(events[1]).toEqual({type:'android_action',target,action:'input',...fields,id:expect.any(String),expires:expect.any(Number)});
  expect(() => run('input',fields)).toThrow();
  const second = snapshot();
  reply(second);
  expect(await input).toMatchObject(second);
  expect(() => run('input',fields)).toThrow();
  const click = run('click',{screen:second.screen,element:'coupon'});
  reply(snapshot(),'blocked');
  expect(await click).toEqual({status:'blocked',elapsedMs:expect.any(Number)});
  expect(() => run('back',{screen:second.screen})).toThrow();
  expect(events).toHaveLength(3);
});

test('некорректный результат не выдаёт экран и блокирует повтор до нового согласия', async () => {
  const invalid = [{}, {screen:'x',elements:[]}, {...snapshot(),image:'secret'}, {screen:crypto.randomUUID()},
    ...[[coupon,coupon], [null], [{...coupon,id:'A'}], [{...coupon,label:'x'.repeat(121)}],
      [{...coupon,label:'a\nb'}], [{...coupon,raw:'secret'}], [{...coupon,actions:['send']}],
      [{...coupon,actions:['click','click']}]].map(elements => ({screen:crypto.randomUUID(),elements}))];
  for (const data of invalid) {
    const {run,reply} = setup();
    const result = run('inspect');
    reply(data);
    expect(await result).toEqual({status:'unverified',elapsedMs:expect.any(Number)});
    expect(() => run('open')).toThrow();
  }
});

test('ответ другого сокета, устаревший UUID, остановка и отзыв не выдают экран', async () => {
  for (const reason of ['duplicate','stop','disconnect','unknown']) {
    const {run,reply,host,session,phone,events} = setup();
    const first = snapshot();
    const start = run('open');
    reply(first);
    await start;
    const job = run('scroll_down',{screen:first.screen});
    host.reply(()=>{},events.at(-1).id,'verified',snapshot());
    if (reason === 'stop') session.androidTurn = undefined;
    if (reason === 'disconnect') host.remove(phone);
    reply(reason === 'duplicate' ? first : snapshot(), reason === 'unknown' ? 'unknown' : 'verified');
    expect(await job).toEqual({status:reason === 'disconnect' ? 'disconnected' : 'unverified',elapsedMs:expect.any(Number)});
    expect(() => run('inspect')).toThrow();
  }
});

test('Telegram не раскрывает данные ответа и сбрасывает предыдущий экран demo', async () => {
  const {run,reply} = setup();
  const first = snapshot();
  const inspect = run('inspect');
  reply(first);
  await inspect;
  const open = run('open',{target:'telegram'});
  reply(snapshot());
  expect(await open).toEqual({status:'verified',elapsedMs:expect.any(Number)});
  expect(() => run('back',{screen:first.screen})).toThrow();
});

test('остановка хода завершает ожидание без ответа телефона', async () => {
  const {controller,run,reply,events} = setup();
  const job = run('open');
  controller.abort();
  expect(await job).toEqual({status:'disconnected',elapsedMs:expect.any(Number)});
  reply(snapshot());
  expect(() => run('open')).toThrow();
  expect(events).toHaveLength(2);
  expect(events[1].type).toBe('android_revoke');
});

test('потерянный ответ не разрешает повторить open', async () => {
  const host = new AndroidActions();
  const session = {androidTurn:new AbortController().signal};
  let sent = 0;
  host.register(() => { sent++; throw Error('потерян ответ'); },[target],2);
  const {registration} = host.run({action:'capabilities'},undefined,session) as any;
  const open = () => host.run({action:'open',target,registration},undefined,session);
  expect(await open()).toMatchObject({status:'unverified'});
  expect(() => open()).toThrow();
  expect(sent).toBe(1);
});

test('даже неиспользованное согласие из capabilities не переходит другому ходу', () => {
  const {session,run,capabilities,events} = setup();
  session.androidTurn = new AbortController().signal;
  expect(capabilities().installed).not.toContain(target);
  expect(() => run('open')).toThrow();
  expect(events).toHaveLength(0);
});

test('androidCheck привязан к активной команде demo, сокету и исходному ходу', async () => {
  const {host,phone,session,run,reply,events} = setup();
  const job = run('open');
  const {id} = events[0];
  expect(host.check(phone,id)).toEqual({allowed:true});
  expect(host.check(()=>{},id)).toEqual({allowed:false});
  expect(host.check(phone,crypto.randomUUID())).toEqual({allowed:false});
  reply(snapshot());
  await job;
  expect(host.check(phone,id)).toEqual({allowed:false});
  const next = run('inspect');
  session.androidTurn = new AbortController().signal;
  expect(host.check(phone,events[1].id)).toEqual({allowed:false});
  reply(snapshot());
  expect(await next).toMatchObject({status:'unverified'});
});

test('verified без полного экрана отклоняется для open и мутаций', async () => {
  for (const action of ['open','click','back']) {
    const {run,reply} = setup();
    const first = snapshot();
    const inspect = run('inspect');
    reply(first);
    await inspect;
    const job = run(action, action === 'open' ? {} : {screen:first.screen,...(action === 'click' && {element:'coupon'})});
    reply();
    expect(await job).toMatchObject({status:'unverified'});
  }
});

test('отзыв старого хода не закрывает новое подключение того же сокета', () => {
  const {host,phone,controller,events,registration} = setup();
  const next = host.register(phone,[target],2);
  expect(next?.registration).toBeString();
  expect(next?.registration).not.toBe(registration);
  controller.abort();
  expect(host.registrationFor(phone)).toBe(next?.registration);
  expect(events).toHaveLength(0);
});
