import {expect, test} from 'bun:test';
import {AndroidActions} from './android';

const target = 'rostics_demo';
const search = {id:'search',label:'Поиск',actions:['input']};
const coupon = {id:'coupon',label:'Острый купон',actions:['click']};
const snapshot = () => ({screen:crypto.randomUUID(),elements:[search,coupon]});

const app = 'ru.kfc.kfc_delivery';
const other = 'org.example.Shop2';

function setup(protocol = 2) {
  const host = new AndroidActions();
  const events:any[] = [];
  const phone = (event:object) => events.push(event);
  const controller = new AbortController();
  const session:{androidTurn?:AbortSignal} = {androidTurn:controller.signal};
  host.register(phone,protocol === 3 ? [app,other] : [target,'telegram'],protocol);
  host.prepareTurn(phone,host.registrationFor(phone))?.(controller.signal);
  const capabilities = () => host.run({action:'capabilities'},undefined,session) as any;
  const {registration} = capabilities();
  const run = (action:string,fields = {}) => host.run({action,target:protocol === 3 ? app : target,registration,...fields},undefined,session);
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

test('v3 принимает только уникальные пакеты и не даёт доступ быстрому или голосовому вызову', () => {
  const {host,phone,session,registration,capabilities,events,run} = setup(3);
  const info = capabilities();
  expect(info).toMatchObject({protocol:3,installed:[app,other],actions:['open','inspect','click','input','scroll_up','scroll_down','back']});
  info.installed.push('org.extra');
  for (const target of ['youtube','rostics_demo','org.extra',app.toUpperCase(),[app]])
    expect(() => run('open',{target})).toThrow();
  expect(() => run('swipe_up')).toThrow();
  for (const source of [phone,undefined]) {
    expect(host.run({action:'capabilities'},source)).toMatchObject({available:false,installed:[],actions:[],access:{capabilities:[],permissions:[]}});
    expect(() => host.run({action:'open',target:app,registration},source,source && session)).toThrow();
  }
  expect(events).toHaveLength(0);
  for (const installed of [[],...[app,'youtube',target,'a','a.','a..b','a.2b','a.b-c','а.b','a.b\n',null,7].map(t => [app,t])]) {
    expect(() => host.register(phone,installed,3)).toThrow();
    expect(capabilities().available).toBe(false);
  }
});

test('v3 пустой open подтверждает только запуск, экран привязан к пакету и расходуется один раз', async () => {
  const {host,phone,events,run,reply} = setup(3);
  const verify = async (job:unknown, data:object) => {
    const {id} = events.at(-1);
    expect(host.check(phone,id).allowed).toBe(true);
    expect(host.check(phone,id).allowed).toBe(false);
    reply(data);
    expect(await job).toMatchObject({status:'verified',...data});
  };
  const empty = {...snapshot(),elements:[]};
  await verify(run('open'),empty);
  expect(() => run('back',{screen:empty.screen})).toThrow();
  const first = snapshot();
  await verify(run('inspect'),first);
  const fields = {screen:first.screen,element:'coupon'};
  expect(() => run('click',{...fields,target:other})).toThrow();
  expect(() => run('input',{screen:first.screen,element:'search',text:'1234'})).toThrow();
  await verify(run('click',fields),snapshot());
  expect(() => run('click',fields)).toThrow();
  expect(events).toHaveLength(3);
});

test('v3 не раскрывает ответ без проверки, при смене устройства, лишних данных и неопределённом результате', async () => {
  for (const reason of ['unchecked','second','empty','tree','private','duplicate']) {
    const {host,phone,events,run,reply} = setup(3);
    const first = snapshot();
    first.elements.push({id:'back',label:'Назад',actions:['back']});
    const open = run('open');
    expect(host.check(phone,events[0].id).allowed).toBe(true);
    reply(first);
    await open;
    const job = run('back',{screen:first.screen});
    const {id} = events[1];
    expect(host.check(()=>{},id).allowed).toBe(false);
    if (reason !== 'unchecked') expect(host.check(phone,id).allowed).toBe(true);
    const second = () => {};
    if (reason === 'second') host.register(second,[app],3);
    const data = snapshot();
    if (reason === 'private') data.elements = [{...coupon,label:'test@example.org'}];
    if (reason === 'empty') data.elements = [];
    if (reason === 'tree') Object.assign(data,{tree:'private'});
    reply(reason === 'duplicate' ? first : data);
    expect(await job).toEqual({status:'unverified',elapsedMs:expect.any(Number)});
    host.remove(second);
    expect(() => run('open')).toThrow();
  }
});

test('v3 передаёт только параметры шага и после отказа не возвращает данные и не повторяет шаг', async () => {
  const {host,phone,events,run,reply} = setup(3);
  let screen = '';
  for (const action of ['inspect','input','scroll_down','scroll_up','back','click']) {
    const fields = action === 'inspect' ? {} : action === 'input' ? {screen,element:'search',text:'сырный соус'}
      : action === 'click' ? {screen,element:'coupon'} : {screen};
    const job = run(action,fields);
    const frame = events.at(-1);
    expect(frame).toEqual({id:expect.any(String),expires:expect.any(Number),type:'android_action',action,target:app,...fields});
    expect(host.check(phone,frame.id).allowed).toBe(true);
    if (action === 'click') {
      reply({tree:'private'},'blocked');
      expect(await job).toEqual({status:'blocked',elapsedMs:expect.any(Number)});
      expect(() => run(action,fields)).toThrow();
    } else {
      const next = snapshot();
      next.elements.push({id:'back',label:'Назад',actions:['back']},
        {id:'list',label:'Список',actions:['scroll_up','scroll_down']});
      reply(next);
      expect(await job).toMatchObject({status:'verified',...next});
      screen = next.screen;
    }
  }
  expect(events).toHaveLength(6);
});

test('v3 принимает карточку PublicWindow и навигацию с пустыми или явными actions', async () => {
  for (const explicit of [true,false]) {
    const {host,phone,events,run,reply} = setup(3);
    const elements = [
      {id:'title',label:'Купоны',actions:[]},
      {id:'back',label:'Назад',actions:explicit ? ['back'] : []},
      {id:'list',label:'Список',actions:explicit ? ['scroll_down','scroll_up'] : []},
      {id:'item_1',label:'Острые крылья 5 шт., картофель фри, сырный соус · 249 ₽',actions:[]},
    ];
    let screen = '';
    for (const action of ['inspect','scroll_down','scroll_up','back']) {
      const job = run(action,screen ? {screen} : {});
      const frame = events.at(-1);
      expect(frame).not.toHaveProperty('element');
      expect(host.check(phone,frame.id).allowed).toBe(true);
      screen = crypto.randomUUID();
      reply({screen,elements});
      expect(await job).toMatchObject({status:'verified',screen,elements});
      expect(() => run('click',{screen,element:'back'})).toThrow();
    }
  }
});

test('v3 не расширяет действия v2 и не принимает навигацию на товаре или дубли направлений', async () => {
  for (const [protocol,id,actions] of [[2,'back',['back']],[3,'item_1',['back']],
    [3,'list',['scroll_down','scroll_down']],[3,'list',['scroll_up','click']]] as const) {
    const {host,phone,events,run,reply} = setup(protocol);
    const job = run('inspect');
    expect(host.check(phone,events[0].id).allowed).toBe(true);
    reply({screen:crypto.randomUUID(),elements:[{id,label:'Список',actions}]});
    expect(await job).toMatchObject({status:'unverified'});
  }
});

test('v3 учитывает явно указанное направление прокрутки и отсутствие кнопки назад', async () => {
  const {host,phone,events,run,reply} = setup(3);
  const job = run('inspect');
  expect(host.check(phone,events[0].id).allowed).toBe(true);
  const screen = crypto.randomUUID();
  reply({screen,elements:[{id:'list',label:'Список',actions:['scroll_down']}]});
  expect(await job).toMatchObject({status:'verified'});
  expect(() => run('scroll_up',{screen})).toThrow();
  expect(() => run('back',{screen})).toThrow();
  expect(events).toHaveLength(1);
});

test('v4 требует явного согласия и пустого списка, v3 не расширяет доступ', () => {
  const {host,phone,run,events,capabilities} = setup(3);
  const unknown = 'org.example.new_app';
  expect(capabilities()).not.toHaveProperty('allApps');
  expect(() => run('open',{target:unknown})).toThrow();
  expect(() => run('open',{target:unknown,allApps:true})).toThrow();
  for (const [installed,protocol,allApps] of [
    [[],4,undefined],[[],4,false],[[],4,1],[[],4,'true'],[[],4,null],
    [undefined,4,true],[null,4,true],[{},4,true],[[app],4,true],[['*'],4,true],
    [[], '4',true],[[app],3,true],[[],3,true],[['telegram'],2,true],[[],undefined,true],
  ] as const) {
    expect(() => host.register(phone,installed,protocol,allApps)).toThrow();
    expect(host.registrationFor(phone)).toBeUndefined();
  }
  expect(events).toHaveLength(0);
});

test('v4 открывает ранее неизвестный пакет без списка, без подстановок, только в исходном ходе', async () => {
  const host = new AndroidActions();
  const events:any[] = [];
  const phone = (event:object) => events.push(event);
  const tab = () => {};
  const controller = new AbortController();
  const session = {androidTurn:controller.signal};
  const {registration} = host.register(phone,[],4,true)!;
  const capabilities = () => host.run({action:'capabilities'},undefined,session) as any;
  expect(capabilities()).not.toHaveProperty('allApps');
  expect(host.prepareTurn(tab,registration)).toBeUndefined();
  expect(host.prepareTurn(phone,crypto.randomUUID())).toBeUndefined();
  const accept = host.prepareTurn(phone,registration)!;
  expect(host.prepareTurn(phone,registration)).toBeUndefined();
  expect(capabilities().available).toBe(false);
  accept(controller.signal);
  expect(capabilities()).toMatchObject({available:true,protocol:4,allApps:true,installed:[],registration});
  expect(host.run({action:'capabilities'},phone)).not.toHaveProperty('allApps');
  const target = 'org.example.New_app2';
  const open = {action:'open',target,registration};
  const run = (fields = {}) => host.run({...open,...fields},undefined,session);
  expect(() => host.run(open,phone,session)).toThrow();
  expect(() => host.run(open,undefined,{androidTurn:new AbortController().signal})).toThrow();
  for (const invalid of ['*','org.*','telegram','youtube','rostics_demo','a..b','a.0b','а.b','a.b ','a.b\n','a.'+'x'.repeat(254),[target],null])
    expect(() => run({target:invalid})).toThrow();
  for (const fields of [{action:'list'},{action:'swipe_up'},{allApps:true},{installed:[]},{shell:'id'},{action:'input',text:'abc'}])
    expect(() => run(fields)).toThrow();
  expect(events).toHaveLength(0);
  const job = run();
  expect(events[0]).toMatchObject({type:'android_action',action:'open',target});
  expect(events[0]).not.toHaveProperty('trustTurn');
  const {id} = events[0];
  expect(host.check(tab,id).allowed).toBe(false);
  expect(host.check(phone,id).allowed).toBe(true);
  expect(host.check(phone,id).allowed).toBe(false);
  const first = snapshot();
  host.reply(phone,id,'verified',first);
  expect(await job).toMatchObject({status:'verified',...first});
  expect(capabilities().installed).toEqual([]);
  expect(() => run({target:'org.other.app'})).toThrow();
  const click = {action:'click',screen:first.screen,element:'coupon'};
  expect(() => run({...click,target:app})).toThrow();
  const pending = run(click);
  host.reply(phone,events[1].id,'verified',snapshot());
  expect(await pending).toMatchObject({status:'unverified'});
  expect(() => run(click)).toThrow();
  expect(capabilities()).not.toHaveProperty('allApps');
  controller.abort();
  expect(events.at(-1)).toEqual({type:'android_revoke',registration});
  expect(host.registrationFor(phone)).toBeUndefined();
});

test('v4 не наследует ход v3, при двух устройствах и при отзыве команда не подтверждается', async () => {
  const {host,phone,session,events,registration:old,capabilities,controller} = setup(3);
  const register = () => host.register(phone,[],4,true)!.registration;
  const registration = register();
  expect(capabilities().available).toBe(false);
  expect(host.prepareTurn(phone,old)).toBeUndefined();
  controller.abort();
  const tab = () => {};
  host.register(tab,[],4,true);
  expect(host.prepareTurn(phone,registration)).toBeUndefined();
  host.remove(tab);
  expect(host.registrationFor(phone)).toBeUndefined();
  const next = register();
  session.androidTurn = new AbortController().signal;
  host.prepareTurn(phone,next)?.(session.androidTurn);
  const job = host.run({action:'open',target:app,registration:next},undefined,session);
  const {id} = events.at(-1);
  expect(host.check(phone,id).allowed).toBe(true);
  host.revokeControl();
  expect(host.check(phone,id).allowed).toBe(false);
  host.reply(phone,id,'verified',snapshot());
  expect(await job).toMatchObject({status:'disconnected'});
  expect(events.at(-1)).toEqual({type:'android_revoke',registration:next});
});

test('причина отключения видна только тому ходу, который получил доступ', () => {
  for (const reason of ['disconnected', 'revoked']) {
    const host = new AndroidActions();
    const device = () => {};
    const grant = host.register(device,[],4,true)!;
    const turn = new AbortController().signal;
    host.prepareTurn(device,grant.registration)!(turn);
    if (reason === 'revoked') host.register(device,null);
    else host.remove(device);
    const query = (androidTurn:AbortSignal) => host.run({action:'capabilities'},undefined,{androidTurn});
    expect(query(turn)).toMatchObject({devices:0,available:false,reason});
    expect(query(new AbortController().signal)).not.toHaveProperty('reason');
  }
});

test('inspect сохраняет регистрацию после отказа и выдаёт только известные причины', async () => {
  const {host,phone,events,run,reply,capabilities} = setup(3);
  for (const reason of ['screen_changed', 'unsupported_layout', 'not_ready', 'authorization', 'tree_limit', 'custom_action',
    'hidden_node', 'unknown_control', 'unknown_label', 'missing_title', 'price_unverified', 'private payload']) {
    const job = run('inspect');
    expect(host.check(phone,events.at(-1).id).allowed).toBe(true);
    reply({reason,raw:'sensitive text'},'blocked');
    expect(await job).toEqual({status:'blocked',elapsedMs:expect.any(Number),
      ...(reason === 'private payload' ? {} : {reason})});
    expect(capabilities().available).toBe(true);
  }
});

test('неподтверждённое чтение сообщает истечение срока и закрывает дальнейшие действия', async () => {
  const {host,phone,events,run,reply,capabilities} = setup(3);
  const job = run('inspect');
  expect(host.check(phone,events.at(-1).id).allowed).toBe(true);
  reply({reason:'expired', raw:'private'}, 'unverified');
  expect(await job).toEqual({status:'unverified',reason:'expired',elapsedMs:expect.any(Number)});
  expect(capabilities().available).toBe(false);
});

test('снимки не входят в старые разрешения и отзываются до позднего ответа', async () => {
  const ordinary = setup(3);
  expect(() => ordinary.run('screenshot')).toThrow();
  for (const end of ['abort','second','unchecked','invalid','denied']) {
    const {host,events,phone,session,controller,reply} = setup(3);
    const {registration} = host.register(phone,[app],3,false,true)!;
    host.prepareTurn(phone,registration)!(session.androidTurn);
    const run = (action:string) => host.run({action,registration,target:app},undefined,session);
    expect(() => run('inspect')).toThrow();
    expect(() => run('click')).toThrow();
    const open = run('open');
    expect(host.check(phone,events.at(-1).id).allowed).toBe(true);
    reply({screen:crypto.randomUUID(),elements:[]});
    await open;
    const frame = run('screenshot');
    if (end !== 'unchecked') expect(host.check(phone,events.at(-1).id).allowed).toBe(true);
    if (end === 'abort') controller.abort();
    if (end === 'second') host.register(()=>{},[app],3);
    reply({image:end==='invalid'?'bad':'/9j//9k=',more:true},end==='denied'?'blocked':'verified');
    const result = await frame;
    expect(result).not.toHaveProperty('image');
    expect(result).not.toHaveProperty('screen');
    expect(host.registrationFor(phone)).toBeUndefined();
  }
});
