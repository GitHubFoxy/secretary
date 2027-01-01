import { AndroidActions } from '../../server/android.ts';
import {test, expect} from 'bun:test';
import {parseAndroid} from '../../server/android-command.js';
import {androidActions} from './android-actions';

test('Только полная команда с явной целью', () => {
  expect(parseAndroid('Открой Ютуб.')).toEqual({action:'open', target:'youtube'});
  expect(parseAndroid('Свайп вниз в Telegram')).toEqual({action:'swipe_down', target:'telegram'});
  expect(parseAndroid('прокрути вверх в YouTube')).toEqual({action:'scroll_up', target:'youtube'});
  for (const text of ['не открой Telegram','открой Telegram и напиши', 'напиши жене', 'свайп вверх','открой настройки'])
    expect(parseAndroid(text)).toBeUndefined();
});

test('Голос и текст используют одно действие только после ручного включения', async () => {
  const commands = [], executed = [];
  const plugin = {
    addListener:async () => ({remove() {}}),
    enable:async ({token} = {}) => ({token, installed:['telegram']}), disable:async () => {},
    execute:async args => { executed.push({action:args.action, target:args.target}); return {status:'verified'}; },
  };
  const enabled = Promise.withResolvers();
  const client = androidActions(plugin, async cmd => { commands.push(cmd); return {}; }, enabled.resolve);
  expect(client.handle('/android on', true)).toBe(false);
  expect(client.handle('открой Telegram')).toBe(false);
  client.handle('/android on');
  await enabled.promise;
  expect(client.handle('открой Telegram')).toBe(true);
  expect(client.handle('Открой телеграм.', true)).toBe(true);
  const runs = commands.filter(c => c.type === 'androidRun');
  expect(runs).toHaveLength(2);
  expect(runs[0]).toEqual(runs[1]);
  const event = {...runs[0].args, id:'1', expires:Date.now()+5000};
  await client.receive({...event, expires:0});
  await client.receive(event);
  client.reset();
  await client.receive(event);
  expect(executed).toEqual([runs[0].args]);
  expect(commands.filter(c => c.type === 'androidReply').map(c => c.status)).toEqual(['blocked','verified','blocked']);
});

function phone(onNotice = () => {}) {
  const host = new AndroidActions(), send = () => {}, replies = [];
  const dialog = Promise.withResolvers(), gesture = Promise.withResolvers();
  const opened = Promise.withResolvers();
  let revoke, token, calls = 0, status;
  const plugin = {
    addListener:async (_, listener) => { revoke = listener; return {remove() {}}; },
    disable:async () => {},
    enable:async options => {
      token = options?.token;
      if (++calls === 2) {
        opened.resolve(token);
        return dialog.promise;
      }
      return {token, installed:['telegram']};
    },
    execute:() => gesture.promise,
  };
  const client = androidActions(plugin, async cmd => {
    if (cmd.type === 'androidState') host.register(send, cmd.installed);
    if (cmd.type === 'androidReply') replies.push(cmd);
  }, message => { onNotice(message); status.resolve(message); });
  return {client, dialog, gesture, replies, opened,
    get status() { return status.promise; },
    get revoke() { const previous = token; return () => revoke?.({token:previous}); },
    devices:() => host.run({action:'capabilities'}).devices,
    on() { status = Promise.withResolvers(); client.handle('/android on'); return status.promise; },
  };
}

test('повторное включение снимает регистрацию до ответа, отмена её не возвращает', async () => {
  const p = phone();
  await p.on();
  expect(p.devices()).toBe(1);
  p.on();
  await p.opened.promise;
  const during = p.devices();
  p.dialog.reject(new Error('Отменено'));
  await p.status;
  expect([during,p.devices()]).toEqual([0,0]);
});

test('нативный Стоп сообщает об отзыве доступа без предположений о состоянии Accessibility', async () => {
  const revoked = Promise.withResolvers();
  const p = phone(message => {
    if (!p.devices()) revoked.resolve(message);
  });
  await p.on();
  p.revoke();
  expect(await revoked.promise).toBe('Доступ к телефону отозван');
});

test('отключение службы снимает регистрацию MCP и выключает быстрые команды', async () => {
  const p = phone();
  await p.on();
  p.revoke();
  expect(p.devices()).toBe(0);
  expect(p.client.handle('Открой Telegram')).toBe(false);
});

test('ответ старого жеста не попадает в новое соединение', async () => {
  const p = phone();
  await p.on();
  const reply = p.client.receive({id:'old', expires:Date.now()+5000});
  p.client.reset();
  p.gesture.resolve({status:'verified'});
  await reply;
  expect(p.replies).toEqual([]);
});

test('после реконнекта старый диалог и отзыв не меняют новое согласие', async () => {
  const p = phone();
  await p.on();
  p.on();
  const token = await p.opened.promise;
  const lateRevoke = p.revoke;
  p.client.reset();
  p.dialog.resolve({token, installed:['telegram']});
  await p.dialog.promise;
  expect(p.devices()).toBe(0);
  await p.on();
  lateRevoke();
  expect(p.devices()).toBe(1);
});

const event = {id:'gesture', action:'scroll_down', target:'youtube'};
async function device(execute, request = async () => ({})) {
  const replies = [];
  let ready, notice;
  const client = androidActions({
    addListener:async () => ({remove(){}}), enable:async ({token}) => ({token, installed:['youtube']}), disable:async () => {}, execute,
  }, cmd => {
    if (cmd.type === 'androidReply') replies.push(cmd.status);
    return request(cmd);
  }, status => {
    notice = status;
    if (status.startsWith('Действия включены')) ready();
  });
  async function connect() {
    const enabled = Promise.withResolvers();
    ready = enabled.resolve;
    client.handle('/android on');
    await enabled.promise;
  }
  await connect();
  return {client, connect, replies, get notice() { return notice; }, frame:{...event, expires:Date.now()+5000}};
}

test('Конкурентные копии ждут один жест, смена параметров не получает его подтверждение', async () => {
  const gesture = Promise.withResolvers();
  let count = 0;
  const {client, replies, frame} = await device(() => { count++; return gesture.promise; });
  const first = client.receive(frame);
  const duplicate = client.receive({...frame});
  gesture.resolve({status:'verified'});
  await Promise.all([first, duplicate]);
  for (const change of [{target:'telegram'}, {action:'open'}, {expires:frame.expires+1}])
    await client.receive({...frame, ...change});
  await client.receive(frame);
  expect(count).toBe(1);
  expect(replies).toEqual(['verified','verified','verified']);
});

for (const status of ['verified', 'unverified']) test(`Потеря ответа при ${status} не приводит к новому жесту`, async () => {
  let count = 0, lost = true;
  const {client, replies, frame} = await device(async () => {
    count++;
    if (status === 'verified') return {status};
    throw new Error('Нет ответа плагина');
  }, async cmd => {
    if (cmd.type === 'androidReply' && lost) { lost = false; throw new Error('Нет ответа Host'); }
  });
  await client.receive(frame);
  await client.receive(frame);
  expect(count).toBe(1);
  expect(replies).toEqual([status,status]);
});

test('После реконнекта старый id не выполняется и поздний ответ не уходит в новый сокет', async () => {
  const gesture = Promise.withResolvers();
  let count = 0;
  const {client, replies, frame, connect} = await device(() => { count++; return gesture.promise; });
  const first = client.receive(frame);
  client.reset();
  await connect();
  gesture.resolve({status:'verified'});
  await first;
  await client.receive(frame);
  await client.receive({...frame, id:'next'});
  expect(count).toBe(2);
  expect(replies).toEqual(['blocked','verified']);
});

test('Потеря ответа androidRun оставляет неизвестный исход без автоматического повтора', async () => {
  const commands = [];
  const enabled = Promise.withResolvers(), outcome = Promise.withResolvers();
  const client = androidActions({
    addListener:async () => ({remove(){}}), enable:async ({token}) => ({token, installed:['youtube']}), disable:async () => {},
  }, async cmd => {
    commands.push(cmd.type);
    if (cmd.type === 'androidRun') throw Object.assign(new Error('timeout'), {uncertain:true});
  }, status => {
    if (status.startsWith('Действия включены')) enabled.resolve();
    else outcome.resolve(status);
  });
  client.handle('/android on');
  await enabled.promise;
  expect(client.handle('Прокрути вниз в YouTube', true)).toBe(true);
  expect(await outcome.promise).toContain('Результат неизвестен, не повторяйте');
  expect(commands).toEqual(['androidState', 'androidState', 'androidRun']);
});

test('Конфликт id не завершает исходный жест на Host и не освобождает устройство', async () => {
  const host = new AndroidActions();
  const gesture = Promise.withResolvers();
  let frame, first, count = 0;
  const send = event => {
    frame = event;
    first = client.receive(event);
  };
  const {client} = await device(() => { count++; return gesture.promise; }, async cmd => {
    if (cmd.type === 'androidState') host.register(send, cmd.installed);
    if (cmd.type === 'androidReply') host.reply(send, cmd.id, cmd.status);
  });
  const result = host.run({action:'scroll_down', target:'youtube'}, send);
  for (const change of [{target:'telegram'}, {action:'open'}, {expires:0}, {expires:frame.expires+1}])
    await client.receive({...frame, ...change});
  const busy = host.run({action:'capabilities'}, send).busy;
  gesture.resolve({status:'verified'});
  await first;
  expect(busy).toBe(true);
  expect(await result).toMatchObject({status:'verified'});
  expect(count).toBe(1);
});

test('При переподключении плашка включённого доступа исчезает до нового согласия', async () => {
  const phone = await device(() => { throw new Error('Неожиданный жест'); });
  expect(phone.notice).toContain('Действия включены');
  phone.client.reset();
  expect(phone.notice).toBe('');
  expect(phone.client.handle('Открой YouTube')).toBe(false);
  await phone.connect();
  expect(phone.notice).toContain('Действия включены');
});

test('v2 связывает результат с полным запросом и передаёт только разрешённые поля', async () => {
  const commands = [], calls = [], ready = Promise.withResolvers();
  const screen = crypto.randomUUID();
  const elements = [{id:'search', label:'Поиск', actions:['input']}];
  const client = androidActions({
    addListener:async () => ({remove(){}}), disable:async () => {},
    enable:async ({token}) => ({token, protocol:2, installed:['rostics_demo']}),
    execute:async args => {
      calls.push(args);
      return {status:'verified', screen, elements, extra:'private'};
    },
  }, async cmd => {
    commands.push(cmd);
    return cmd.type === 'androidCheck' ? {allowed:true} : {registration:'test'};
  }, ready.resolve);
  client.handle('/android on');
  await ready.promise;
  expect(commands.at(-1)).toEqual({type:'androidState', installed:['rostics_demo'], protocol:2});
  const frame = {id:crypto.randomUUID(), target:'rostics_demo', action:'input', expires:Date.now()+5000,
    screen:crypto.randomUUID(), element:'search', text:'Острый'};
  await client.receive({...frame, type:'android_action', token:'unexpected'});
  for (const change of [{screen}, {element:'other'}, {text:'Другой'}]) await client.receive({...frame, ...change});
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject(frame);
  expect(calls[0].token).not.toBe('unexpected');
  expect(commands.filter(c => c.type === 'androidReply')).toEqual([
    {type:'androidReply', id:frame.id, status:'verified', screen, elements},
  ]);
});

test('смена чата отзывает регистрацию и отменяет ожидающий диалог', async () => {
  const p = phone();
  await p.on();
  p.client.leaveSession();
  expect(p.devices()).toBe(0);
  p.on();
  const token = await p.opened.promise;
  p.client.leaveSession();
  p.dialog.resolve({token, installed:['telegram']});
  await p.dialog.promise;
  expect(p.devices()).toBe(0);
  expect(p.client.handle('Открой Telegram')).toBe(false);
});

test('смена чата до ответа Host не даёт начать новый запрос согласия', async () => {
  const barrier = Promise.withResolvers();
  let asked = 0;
  const client = androidActions({
    addListener:async () => ({remove(){}}), disable:async () => {},
    enable:async ({token}) => { asked++; return {token, installed:['youtube']}; },
  }, () => barrier.promise, () => {});
  client.handle('/android on');
  client.leaveSession();
  barrier.resolve();
  await Bun.sleep(0);
  expect(asked).toBe(0);
});

test('отзыв во время проверки хода не позволяет выполнить отложенную команду', async () => {
  const ready = Promise.withResolvers(), check = Promise.withResolvers();
  let calls = 0;
  const replies = [];
  const client = androidActions({
    addListener:async () => ({remove(){}}), disable:async () => {},
    enable:async ({token}) => ({token, protocol:2, installed:['rostics_demo']}),
    execute:async () => { calls++; return {status:'verified', screen:crypto.randomUUID()}; },
  }, async cmd => {
    if (cmd.type === 'androidCheck') return calls ? check.promise : {allowed:true};
    if (cmd.type === 'androidReply') replies.push(cmd.status);
    return {registration:'current'};
  }, ready.resolve);
  client.handle('/android on');
  await ready.promise;
  const open = id => client.receive({id, target:'rostics_demo', action:'open', expires:Date.now()+5000});
  client.revokedByHost('previous');
  await open('first');
  expect(replies).toEqual(['unverified']);
  const pending = open('delayed');
  client.revokedByHost('current');
  check.resolve({allowed:true});
  await pending;
  expect(calls).toBe(1);
});

test('выбранные пакеты требуют v3, проверку хода и отзываются с завершением хода', async () => {
  const ready = Promise.withResolvers(), target = 'org.example.catalog';
  const actions = [], results = [];
  let allowed = false;
  const client = androidActions({
    addListener:async () => ({remove(){}}), disable:async () => {},
    enable:async ({token,protocol}) => ({token,protocol,installed:[target]}),
    execute:async ({action}) => { actions.push(action); return {status:'verified',screen:crypto.randomUUID(),elements:[]}; },
  }, async cmd => {
    if (cmd.type === 'androidCheck') return {allowed};
    if (cmd.type === 'androidReply') results.push(cmd.status);
    if (cmd.protocol === 3) return {registration:'test'};
  }, ready.resolve);
  expect(client.handle('/android apps', true)).toBe(false);
  client.handle('/android apps');
  expect(await ready.promise).toContain(target);
  expect(client.takeMessageRegistration()).toBe("test");
  expect(client.takeMessageRegistration()).toBeUndefined();
  const open = (pkg = target) => client.receive({id:crypto.randomUUID(), target:pkg, action:'open', expires:Date.now()+5000});
  await open();
  allowed = true;
  await open('org.other.catalog');
  await open();
  client.revokedByHost('test');
  await open();
  expect(actions).toEqual(['open']);
  expect(results).toEqual(['blocked','blocked','verified','blocked']);
});

test('прежний APK не может заменить выбор пакетов режимом жестов', async () => {
  const ready = Promise.withResolvers();
  const client = androidActions({
    addListener:async () => ({remove(){}}), disable:async () => {},
    enable:async ({token}) => ({token,protocol:2,installed:['telegram']}),
  }, async () => ({}), ready.resolve);
  client.handle('/android apps');
  expect(await ready.promise).toContain('Обновите APK');
});

test('все приложения требуют отдельного согласия, не раскрывают список и не переживают отзыв', async () => {
  const unknown = 'example.installed.later';
  const registrations = [], actions = [];
  let state, consent;
  const client = androidActions({
    addListener:async () => ({remove(){}}), disable:async () => {},
    enable:async ({token}) => ({token,...consent}),
    execute:async ({target}) => {
      actions.push(target);
      return {status:'verified',screen:crypto.randomUUID(),elements:[]};
    },
  }, async cmd => {
    if (cmd.type === 'androidCheck') return {allowed:true};
    if (cmd.type === 'androidState' && cmd.installed) {
      registrations.push(cmd);
      return {registration:'once'};
    }
  }, () => {}, s => state = s);
  const open = () => client.receive({id:crypto.randomUUID(),target:unknown,action:'open',expires:Date.now()+5000});
  consent = {protocol:3,installed:['example.selected']};
  await client.configure('all');
  expect(state.active).toBe(false);
  await client.configure('apps');
  await open();
  expect(actions).toEqual([]);
  await client.configure('off');
  consent = {protocol:4,installed:[],allApps:true};
  await client.configure('apps');
  expect(state.active).toBe(false);
  await client.configure('all');
  expect(state.allApps).toBe(true);
  expect(client.takeMessageRegistration()).toBe('once');
  expect(client.takeMessageRegistration()).toBeUndefined();
  await open();
  client.revokedByHost('once');
  await open();
  expect(actions).toEqual([unknown]);
  expect(state.allApps).toBe(false);
  expect(registrations).toEqual([
    {type:'androidState',protocol:3,installed:['example.selected']},
    {type:'androidState',protocol:4,installed:[],allApps:true},
  ]);
  consent.installed = [unknown];
  await client.configure('all');
  expect(registrations).toHaveLength(2);
});

test('inspect передаёт только код отказа, без текста и дерева экрана', async () => {
  const replies = [];
  const notices = [];
  let reason = 'screen_changed';
  const client = androidActions({
    addListener:async () => ({remove(){}}), disable:async () => {},
    enable:async ({token}) => ({token,protocol:4,installed:[],allApps:true}),
    execute:async () => ({status:reason==='expired'?'unverified':'blocked',reason,raw:'private',elements:['private']}),
  }, async cmd => {
    if (cmd.type === 'androidCheck') return {allowed:true};
    if (cmd.type === 'androidState') return {registration:'once'};
    if (cmd.type === 'androidReply') replies.push(cmd);
  }, text => notices.push(text));
  await client.configure('all');
  const inspect = id => client.receive({id,target:'org.example.catalog',action:'inspect',expires:Date.now()+5000});
  await inspect('1');
  reason = 'private';
  await inspect('2');
  expect(notices.at(-1)).toContain('причину');
  reason = 'not_ready';
  await inspect('3');
  reason = 'expired';
  await inspect('4');
  expect(notices.at(-1)).toContain('истёк');
  expect(notices.join(' ')).not.toContain('private');
  client.revokedByHost('once');
  await Bun.sleep(0);
  expect(notices.at(-1)).toContain('истёк');
  expect(replies).toEqual([
    {type:'androidReply',id:'1',status:'blocked',reason:'screen_changed'},
    {type:'androidReply',id:'2',status:'blocked'},
    {type:'androidReply',id:'3',status:'blocked',reason:'not_ready'},
    {type:'androidReply',id:'4',status:'unverified',reason:'expired'},
  ]);
});

test('кадр разрешается отдельно и не переотправляется при повторе ID', async () => {
  const replies=[], target='sample.catalog';
  let reads=0;
  const client=androidActions({
    addListener:async()=>({remove(){}}),disable:async()=>{},
    enable:async opts=>({...opts,installed:[target]}),
    execute:async()=>{reads++;return {status:'verified',image:'frame',more:true,raw:'private'};},
  },async cmd=>{
    if(cmd.type==='androidCheck')return {allowed:true};
    if(cmd.type==='androidState' && cmd.screenshot)return {registration:'once'};
    if(cmd.type==='androidReply')replies.push(cmd);
  },()=>{});
  await client.configure('frames');
  const frame={id:'a',target,action:'screenshot',expires:Date.now()+15000};
  await client.receive(frame);
  await client.receive(frame);
  expect(reads).toBe(1);
  expect(replies).toEqual([{type:'androidReply',id:'a',status:'verified',image:'frame',more:true}]);
});

test('доверие хранит телефон, реконнект не переигрывает просьбу, Стоп забывает выбор', async () => {
  const scope = 'a'.repeat(64), sent=[], prompts=[];
  let state, saved, runs=0;
  const plugin={
    addListener:async()=>({remove(){}}), disable:async()=>{},
    enable:async options=>{
      prompts.push(options);
      saved={scope:options.scope,protocol:4,allApps:true,installed:[],remote:options.remote,trusted:true};
      return {...saved,token:options.token};
    },
    restore:async options=>saved?.scope===options.scope ? {...saved,token:options.token} : {trusted:false,remembered:false,reason:'none'},
    forget:async()=>{saved=undefined;},
    execute:async()=>{runs++;return {status:'blocked'};}
  };
  const make=()=>androidActions(plugin,async cmd=>{
    sent.push(cmd);
    if(cmd.type==='androidCheck')return {allowed:true};
    if(cmd.installed)return {registration:crypto.randomUUID()};
  },()=>{},s=>state=s);
  const a=make();
  await a.restore(scope);
  expect(state.active).toBe(false);
  await a.configure('all',{scope,remember:true,remote:true});
  expect(state.trusted).toBe(true);
  expect(state.ready).toBe(false);
  expect(a.takeMessageRegistration()).toBeUndefined();
  expect(sent.at(-1)).toMatchObject({scope,trusted:true,remote:true,protocol:4});
  a.leaveSession();
  expect(state.active).toBe(true);
  const cmd={id:'old',trustTurn:crypto.randomUUID(),target:'example.catalog',action:'inspect',expires:Date.now()+5000};
  await a.receive({...cmd, id:'no-turn',trustTurn:undefined});
  expect(runs).toBe(0);
  await a.receive(cmd);
  a.reset();
  await a.restore(scope);
  await a.receive(cmd);
  expect(runs).toBe(1);
  a.destroy();
  const b=make();
  await b.restore('b'.repeat(64));
  expect(state.active).toBe(false);
  await b.restore(scope);
  expect(state.trusted).toBe(true);
  expect(prompts).toHaveLength(1);
  await b.configure('off');
  expect(saved).toBeUndefined();
  await b.restore(scope);
  expect(state.active).toBe(false);
});

test('позднее восстановление после Стоп не регистрирует телефон и не включает кадры',async()=>{
  const ready=Promise.withResolvers(),result=Promise.withResolvers(),sent=[];
  const plugin={addListener:async()=>({remove(){}}),disable:async()=>{},forget:async()=>{},
    restore:({token})=>{ready.resolve(token);return result.promise;}};
  const client=androidActions(plugin,async cmd=>{sent.push(cmd);},()=>{});
  const pending=client.restore('a'.repeat(64));
  const token=await ready.promise;
  await client.configure('off');
  result.resolve({token,protocol:3,installed:['sample.catalog'],trusted:true,remote:false});
  await pending;
  expect(sent.some(cmd=>cmd.installed)).toBe(false);
});

test('ответ другого сопряжения не разрешает доступ даже с правильным токеном', async()=>{
  const sent=[];
  const plugin={addListener:async()=>({remove(){}}),disable:async()=>{},
    restore:async({token})=>({token,protocol:3,scope:'b'.repeat(64),installed:['sample.catalog'],trusted:true,remote:false})};
  const client=androidActions(plugin,async cmd=>{sent.push(cmd);return {registration:'test'};},()=>{});
  await client.restore('a'.repeat(64));
  expect(sent.some(cmd=>cmd.installed)).toBe(false);
});

for (const fail of [true,false]) test('Стоп при потере сети, ошибка удаления = '+fail,async()=>{
  const done=Promise.withResolvers();
  let state,notice;
  const plugin={addListener:async()=>({remove(){}}),disable:async()=>{},forget:()=>done.promise,
    restore:async({token,scope})=>({token,scope,protocol:3,installed:['sample.catalog'],trusted:true,remote:false})};
  const client=androidActions(plugin,async()=>({registration:'test'}),s=>notice=s,s=>state=s);
  await client.restore('a'.repeat(64));
  const stop=client.configure('off');
  client.reset();
  if (fail) done.reject(Error()); else done.resolve();
  await stop;
  expect(state.remembered).toBe(fail);
  expect(notice).toContain(fail?'Не удалось удалить':'отозван');
  await client.restore('a'.repeat(64));
  expect(state.active).toBe(false);
});

test('ошибка удаления при нативном Стоп не превращается в временную паузу с авторегистрацией', async()=>{
  let notify, current, state, attempts=0;
  const notice=Promise.withResolvers(),scope='a'.repeat(64);
  const plugin={
    addListener:async(_,fn)=>{ notify=fn; return {remove(){}}; },
    disable:async()=>{},
    restore:async({token})=>{
      attempts++;
      current=token;
      return {trusted:true,installed:[],protocol:4,allApps:true,scope,remote:false,token};
    }
  };
  const client=androidActions(plugin,async()=>({registration:'once'}),
    message=>{if(!state.active)notice.resolve(message);},s=>state=s);
  await client.restore(scope);
  notify({token:current,forgetFailed:true});
  expect(await notice.promise).toContain('Не удалось удалить');
  await client.restore(scope);
  expect(attempts).toBe(1);
  expect(state.active).toBe(false);
});

test('отзыв хода пока ждём androidCheck исключает выполнение без удаления доверия',async()=>{
  const ready=Promise.withResolvers(), check=Promise.withResolvers();
  let runs=0, token;
  const revoked=[];
  const plugin={addListener:async()=>({remove(){}}),disable:async()=>{},
    restore:async o=>{token=o.token;return {...o,trusted:true,remote:true,protocol:4,installed:[],allApps:true}},
    revokeTurn:async o=>{revoked.push(o);return {revoked:true}},
    execute:async()=>{runs++;return {status:'blocked'}}};
  const client=androidActions(plugin,async cmd=>{
    if(cmd.installed)return {registration:'phone'};
    if(cmd.type==='androidCheck'){ready.resolve();return check.promise}
  },()=>{});
  await client.restore('a'.repeat(64));
  const turn=crypto.randomUUID();
  const cmd={id:'a',target:'example.catalog',action:'open',trustTurn:turn,expires:Date.now()+5000};
  const pending=client.receive(cmd);
  await ready.promise;
  await client.endTurn('other',turn);
  expect(revoked).toEqual([]);
  await client.endTurn('phone',turn);
  check.resolve({allowed:true});
  await pending;
  expect(runs).toBe(0);
  expect(revoked).toEqual([{token,trustTurn:turn}]);
  expect(client.trustedRegistration()).toBe('phone');
  await client.receive({...cmd,id:'b',trustTurn:crypto.randomUUID()});
  expect(runs).toBe(1);
});

test('без Host локальный Стоп забывает выбор даже до восстановления',async()=>{
  let deleted=0, state;
  const plugin={addListener:async()=>({remove(){}}),disable:async()=>{},forget:async()=>{deleted++}};
  const client=androidActions(plugin,async()=>{throw Error('offline')},()=>{},s=>state=s);
  client.localTrust(true);
  expect(state.remembered).toBe(true);
  await client.configure('off');
  expect(deleted).toBe(1);
  expect(state.remembered).toBe(false);
  await client.restore('a'.repeat(64));
  expect(state.active).toBe(false);
});

test('смена условий объясняется даже после успешного удаления',async()=>{
  for(const remembered of [false,true]){
    let status;
    const plugin={addListener:async()=>({remove(){}}),disable:async()=>{},
      restore:async()=>({trusted:false,reason:'changed',remembered})};
    const client=androidActions(plugin,async()=>{},s=>status=s);
    await client.restore('a'.repeat(64));
    expect(status).toContain('Условия доступа изменились');
    expect(status.includes('Стоп')).toBe(remembered);
  }
});

test('при отказе нативного отзыва следующая команда не получает доступ',async()=>{
  let disabled=0;
  const plugin={addListener:async()=>({remove(){}}),disable:async()=>{disabled++},
    restore:async o=>({...o,trusted:true,remote:false,protocol:4,installed:[],allApps:true}),
    revokeTurn:async()=>({revoked:false})};
  const client=androidActions(plugin,async cmd=>cmd.installed ? {registration:'phone'} : {},()=>{});
  await client.restore('b'.repeat(64));
  expect(client.trustedRegistration()).toBe('phone');
  await client.endTurn('phone',crypto.randomUUID());
  expect(disabled).toBe(2);
  await client.restore('b'.repeat(64));
  expect(client.trustedRegistration()).toBeUndefined();
});
