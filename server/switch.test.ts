import {test,expect} from 'bun:test';
import {openDatabase} from './database';
import {Sessions} from './sessions';
import {subscriptions,codexQuota,quotaWindows,goQuota} from './subscriptions';
import {retryAfter,launchFailure} from './retry';
import type {TurnOptions} from './harness';

const tick = () => Bun.sleep(0);
const routeConfig = [
  {harness:'codex',model:'main',reasoning:'high',account:'a'.repeat(64),limitId:'codex'},
  {harness:'opencode',model:'opencode-go/backup',reasoning:'high',account:'b'.repeat(64),limitId:'go'}
].map(r=>({...r,maxDebit:2,subscriptionOnly:true,exclusive:true}));
async function setup(db=openDatabase(':memory:'),id?:number) {
  const calls:{text:string;options:TurnOptions;end:(success:boolean)=>void}[]=[];
  const provider = subscriptions(['codex','opencode'],JSON.stringify(routeConfig));
  const quota = {codex:0,opencode:50};
  provider.catalog = async harness => provider.routes.filter(r=>r.harness===harness)
    .map(r=>({id:r.model,supportedReasoningEfforts:[{reasoningEffort:'high'}]}));
  provider.quota = async r=>({left:quota[r.harness as keyof typeof quota]});
  const run = (options:TurnOptions,text:string)=>new Promise<boolean>(end=>calls.push({options,text,end}));
  const sessions=new Sessions(db,{subscriptions:provider,turns:{opencode:run,codex:run},
    onChange(){},onEvent(){},checkModel:async()=>{}});
  sessions.load('/tmp/.secretary');
  const target=id ? sessions.get(id) : await sessions.create({folder:'/tmp',harness:'codex',model:'main',reasoning:'high'});
  const settings={mode:'ask' as const,candidateId:provider.routes[1].id,reserve:5 as const,allowContext:true,equivalent:true};
  const sourceId=sessions.switchSources().sources.find(s=>s.harness==='codex' && s.model==='main')!.sourceId;
  return {calls,sessions,target,settings,db,quota,provider,sourceId};
}

test('решение связано с версией и UUID, одно поручение без смены настроек и чужого resume',async()=>{
  const {sessions,target,settings,calls,quota,provider,sourceId}=await setup();
  const id=target.id;
  expect((await sessions.switchSettings(sourceId)).settings.reserve).toBeNull();
  const saved=await sessions.saveSwitchSettings(sourceId,settings,0);
  expect(saved.candidates[0].label).toContain('high');
  target.send('первая');
  await tick();
  const {queueId,version,state}=target.switchOffer!;
  expect(state).toBe('ask');
  const cmd={id,queueId,version,decision:'continue',clientMessageId:crypto.randomUUID()};
  expect(()=>sessions.switchDecision({...cmd,version:version+1})).toThrow();
  sessions.switchDecision(cmd);
  sessions.switchDecision(cmd);
  expect(()=>sessions.switchDecision({...cmd,decision:'wait'})).toThrow();
  await tick();
  expect(calls).toHaveLength(1);
  const {options,text}=calls[0];
  expect(options.model).toBe('opencode-go/backup');
  expect(options.resumeId).toBeNull();
  expect(options.onSteer).toBeUndefined();
  expect(text).toContain('первая');
  target.send('вторая');
  expect(text).not.toContain('вторая');
  options.onModel!('opencode-go/backup','high');
  options.onSessionId('backup-only');
  await options.verifySubscription!();
  options.onDispatching();options.onAccepted();
  expect(target.switchOffer).toBeNull();
  expect(target.info.model).toBe('main');
  expect(target.info.harness_session_id).toBeNull();
  quota.codex=40;
  options.onEvent({type:'opencode_result',text:'готово',stopReason:'end_turn'});
  calls[0].end(true);
  await tick();
  expect(calls[1].options.model).toBe('main');
  expect(calls[1].text).toContain('вторая');
  expect(calls[1].text).toContain('готово');
});

test('авто требует явный резерв, повторно проверяет остаток и переживает рестарт',async()=>{
  const a=await setup();
  const id=a.target.id;
  await a.sessions.saveSwitchSettings(a.sourceId,{...a.settings,mode:'auto',reserve:null},0);
  a.target.send('текст');await tick();
  expect(a.target.switchOffer?.state).toBe('waiting');
  expect(a.calls).toHaveLength(0);
  const b=await setup(a.db,id);
  expect((await b.sessions.switchSettings(b.sourceId)).settings.reserve).toBeNull();
  b.quota.opencode=6;
  await b.sessions.saveSwitchSettings(b.sourceId,{...b.settings,mode:'auto'},1);
  await tick();
  expect(b.calls).toHaveLength(0);
  b.quota.opencode=20;
  b.target.recheckSwitch();await tick();
  expect(b.calls).toHaveLength(1);
  b.calls[0].end(false);await tick();
  expect(b.target.switchOffer?.state).toBe('blocked');
  b.target.recheckSwitch();await tick();
  expect(b.calls).toHaveLength(1);
  b.target.cancelQueued(b.target.switchOffer!.queueId);
  expect(b.target.switchOffer).toBeNull();
});

test('неизвестная квота и пустой каталог не запускают замену',async()=>{
  const a=await setup();
  await a.sessions.saveSwitchSettings(a.sourceId,{...a.settings,mode:'auto'},0);
  a.provider.catalog=async()=>[];
  a.target.send('задача');await tick();
  expect(a.target.switchOffer?.candidate?.available).toBe(false);
  a.provider.quota=async()=>{throw Error('offline')};
  a.target.recheckSwitch();await tick();
  expect(a.target.switchOffer?.reason).toContain('проверить');
  expect(a.calls).toHaveLength(0);
  a.target.stop();
});

test('пересечения окон, независимые группы и запрет доплат',()=>{
  expect(quotaWindows([{used:100,reset:20},{used:16},{used:100,reset:90}],10))
    .toEqual({left:0,checkAt:20,retryAt:90});
  expect(quotaWindows([{used:100,reset:20},{used:100}],10).retryAt).toBeUndefined();
  const snapshot={limitId:'main',primary:{usedPercent:50}};
  expect(()=>codexQuota({rateLimits:snapshot},'other')).toThrow();
  expect(()=>codexQuota({rateLimits:{...snapshot,credits:{hasCredits:true}}},'main')).toThrow();
  expect(()=>subscriptions(['codex'],JSON.stringify([{...routeConfig[0],exclusive:false}]))).toThrow();
});

test('Retry-After поддерживает секунды и HTTP-date, 429 не доказывает квоту',()=>{
  expect(retryAfter('12',400)).toBe(12400);
  expect(retryAfter('Thu, 01 Jan 1970 00:01:00 GMT',10)).toBe(60000);
  expect(retryAfter('-1')).toBeUndefined();
  expect(launchFailure(new Error('CLI_MISSING')).transient).toBe(false);
  expect(launchFailure({status:429,headers:{'retry-after':'90'}}).kind).toBe('rate');
  expect(launchFailure({status:401,headers:{'Retry-After':'60'}}).transient).toBe(false);
});

test('явное ожидание сохраняется при перезапуске и заканчивается только при свежей доступности', async()=>{
  const a=await setup();
  const id=a.target.id;
  await a.sessions.saveSwitchSettings(a.sourceId,a.settings,0);
  a.target.send('текст');await tick();
  const {queueId,version}=a.target.switchOffer!;
  a.sessions.switchDecision({id,queueId,version,decision:'wait',clientMessageId:crypto.randomUUID()});
  await tick();
  const b=await setup(a.db,id);
  b.sessions.resumePending();await tick();
  expect(b.target.switchOffer?.state).toBe('waiting');
  expect(b.calls).toHaveLength(0);
  b.quota.codex=80;
  b.target.recheckSwitch();await tick();
  expect(b.calls[0].options.model).toBe('main');
  expect(b.target.switchOffer).toBeNull();
});

test('просроченное предложение и изменение маршрута не запускают поручение',async()=>{
  for (const expired of [true,false]) {
    const a=await setup();
    const id=a.target.id;
    await a.sessions.saveSwitchSettings(a.sourceId,a.settings,0);
    a.target.send('текст');await tick();
    const {queueId,version}=a.target.switchOffer!;
    if (expired) a.db.run("UPDATE switch_pending SET data=json_set(data,'$.offer.expiresAt',1)");
    else a.target.configure('codex','other','high');
    a.target.recheckSwitch();await tick();
    expect(a.target.switchOffer?.state).toBe('blocked');
    expect(()=>a.sessions.switchDecision({id,queueId,version,decision:'continue',clientMessageId:crypto.randomUUID()})).toThrow();
    expect(a.calls).toHaveLength(0);
    a.target.stop();
  }
});

test('неподтверждённая модель не получает ввод, неопределённая доставка не повторяется',async()=>{
  for (const dispatched of [true,false]) {
    const a=await setup();
    const id=a.target.id;
    await a.sessions.saveSwitchSettings(a.sourceId,{...a.settings,mode:'auto'},0);
    a.target.send('текст');await tick();
    const {options,end}=a.calls[0];
    if (dispatched) {
      options.onModel!('opencode-go/backup','high');
      await options.verifySubscription!();
      options.onDispatching();
    } else expect(()=>options.onDispatching()).toThrow();
    end(false);await tick();
    const b=await setup(a.db,id);
    b.sessions.resumePending();await tick();
    expect(b.calls).toHaveLength(0);
    if (dispatched) expect(b.target.events().some(e=>e.type==='delivery_uncertain')).toBe(true);
    else expect(b.target.switchOffer?.state).toBe('blocked');
  }
});

test('две сессии не резервируют одну подписку одновременно',async()=>{
  const a=await setup();
  const other=await a.sessions.create({folder:'/tmp',harness:'codex',model:'main',reasoning:'high'});
  await a.sessions.saveSwitchSettings(a.sourceId,{...a.settings,mode:'auto'},0);
  a.target.send('первая');other.send('вторая');await tick();
  expect(a.calls).toHaveLength(1);
  expect(other.switchOffer?.state).toBe('waiting');
  other.stop();
});

test('Retry-After из JSON-RPC после рестарта остаётся нижней границей даже при ручном клике',async()=>{
  const a=await setup();
  const child=await a.sessions.create({folder:'/tmp',harness:'codex',model:'other',reasoning:null});
  const failed = async () => {throw new Error('RPC failed',{cause:{data:{status:503,headers:{'Retry-After':'7200'}}}})};
  const sessions=new Sessions(a.db,{turns:{codex:failed},checkModel:async()=>{},onEvent(){},onChange(){}});
  sessions.load('/tmp/.secretary');
  const start=Date.now();
  sessions.get(child.id).send('текст');await tick();
  const b=await setup(a.db,child.id);
  b.sessions.resumePending();
  const item=b.target.queue.list()[0];
  expect(item.retry.retryAt).toBeGreaterThanOrEqual(start+7200000);
  b.target.sendQueued(item.id);
  expect(b.calls).toHaveLength(0);
  b.target.stop();
});

test('#243: остаток недели не открывает исчерпанный месяц, после обновления доступность возвращается',()=>{
  const windows = [
    {id:'rolling' as const,percent:100,limited:true,resetsAt:'2026-12-10T00:00:00Z'},
    {id:'weekly' as const,percent:16,limited:false},
    {id:'monthly' as const,percent:100,limited:true,resetsAt:'2026-12-20T00:00:00Z'},
  ];
  expect(goQuota(windows,Date.parse('2026-12-09'))).toEqual({left:0,
    checkAt:Date.parse('2026-12-10'),retryAt:Date.parse('2026-12-20')});
  expect(windows[1].percent).toBe(16);
  expect(goQuota(windows,Date.parse('2026-12-21')).left).toBe(0);
  expect(goQuota(windows.map(w=>w.limited ? {...w,percent:0,limited:false}:w)).left).toBe(84);
});

test('остаток перепроверяется перед передачей, внутренний повтор не становится квотой',async()=>{
  const a=await setup();
  await a.sessions.saveSwitchSettings(a.sourceId,{...a.settings,mode:'auto'},0);
  a.target.send('текст');await tick();
  const {options,end}=a.calls[0];
  a.quota.opencode=5;
  await expect(options.verifySubscription!()).rejects.toThrow();
  end(false);await tick();
  const child=await a.sessions.create({folder:'/tmp',harness:'codex',model:'other',reasoning:null});
  child.send('задача');
  const next=a.calls[1];
  next.options.onDispatching();next.options.onAccepted();
  next.options.onEvent({method:'session/update',params:{update:{_meta:{'opencode/retry':{
    error:{type:'provider.rate-limit'},attempt:1,nextRetryAt:'2026-12-20T00:00:00Z'}}}}});
  expect(child.harnessRetry?.attempt).toBe(1);
  next.end(true);await tick();
  expect(child.harnessRetry).toBeUndefined();
  expect(child.events().some(e=>e.type==='usage_limit')).toBe(false);
});

test('завершение фоновой задачи не передаёт историю другому провайдеру и не продлевает срок', async () => {
  const {sessions,target,settings,calls,provider,sourceId}=await setup();
  await sessions.saveSwitchSettings(sourceId,{...settings,mode:'auto'},0);
  const jobUntil = Date.now()+120000;
  target.queue.add('событие завершения',[],false,false,undefined,[],{jobUntil});
  target.resumePending();
  await tick();
  expect(calls).toHaveLength(0);
  expect(target.switchOffer).toMatchObject({state:'waiting',candidate:null,expiresAt:jobUntil});
  sessions.stop(target.id);
});
test('пять рестартов до передачи не дают четвёртого запуска',async()=>{
  let a=await setup();
  const child=await a.sessions.create({folder:'/tmp',harness:'codex',model:'other',reasoning:null});
  child.send('одна операция');
  let launches=a.calls.length;
  for(let i=0;i<5;i++){
    a=await setup(a.db,child.id);
    // Advance only the durable deadline, leaving the reservation and counter intact.
    a.db.run("UPDATE pending_messages SET images=json_set(images,'$.retryAt',1)");
    a.sessions.resumePending();
    launches+=a.calls.length;
  }
  expect(launches).toBe(3);
  expect(a.target.queue.length).toBe(1);
});

test('устаревший маршрут, старый клиент и смена подписки не переносят согласие',async()=>{
  const a=await setup();
  const auto={...a.settings,mode:'auto' as const};
  a.db.run('INSERT INTO switch_settings VALUES(?,?,?)',[a.target.id,a.provider.routes[0].id,JSON.stringify(auto)]);
  expect((await a.sessions.switchSettings(a.sourceId)).settings.allowContext).toBe(false);
  await a.sessions.saveSwitchSettings(a.sourceId,auto,0);
  a.provider.routes[0]={...a.provider.routes[0],id:'new-route',account:'d'.repeat(64)};
  for(const stale of [a.sourceId,a.provider.routes[0].id,a.target.id,null,undefined])
    expect(()=>a.sessions.saveSwitchSettings(stale,auto,0)).toThrow();
  const changed=a.sessions.switchSources().sources.find(s=>s.model==='main')!;
  expect((await a.sessions.switchSettings(changed.sourceId)).settings.mode).toBe('ask');
  a.target.send('проверка');
  await tick();
  expect(a.calls).toHaveLength(0);
  a.target.stop();
});

test('правило пары общее для чатов и нового Worker, смена модели и провайдера отделяет правила',async()=>{
  const a=await setup();
  const base={folder:'/tmp',harness:'codex',model:'main',reasoning:'high'};
  const other=await a.sessions.create(base);
  const sameName=await a.sessions.create({...base,harness:'opencode',model:'pag/main'});
  const more=await a.sessions.create({...base,harness:'opencode',model:'other/main'});
  await a.sessions.saveSwitchSettings(a.sourceId,a.settings,0);
  const worker=await a.sessions.create({...base,parentId:a.target.id});
  const list=a.sessions.switchSources().sources;
  expect(list.filter(s=>s.model==='main')).toHaveLength(1);
  expect(new Set(list.map(s=>s.sourceId)).size).toBe(4);
  for(const s of [sameName,more]) {
    const pair=list.find(p=>p.model===s.info.model)!;
    expect((await a.sessions.switchSettings(pair.sourceId)).settings.allowContext).toBe(false);
  }
  for(const s of [a.target,other,worker]) s.send('проверка');
  await tick();
  for(const s of [a.target,other,worker]) expect(s.switchOffer?.state).toBe('ask');
  const offer=worker.switchOffer!;
  await a.sessions.saveSwitchSettings(a.sourceId,{...a.settings,mode:'wait'},1);
  await tick();
  for(const s of [a.target,other,worker]) expect(s.switchOffer?.state).toBe('waiting');
  expect(()=>a.sessions.switchDecision({id:worker.id,version:offer.version,queueId:offer.queueId,decision:'continue',clientMessageId:crypto.randomUUID()})).toThrow();
  for(const s of [a.target,other,worker]) s.stop();
  a.provider.routes.push({...a.provider.routes[0],model:'other',id:'other-route'});
  sameName.configure('codex','other','high');
  sameName.send('другая пара');await tick();
  expect(sameName.switchOffer?.candidate).toBeNull();
  expect(a.calls).toHaveLength(0);
  sameName.stop();
});

test('основная восстановилась перед dispatch, резерв не получает текст',async()=>{
  const a=await setup();
  await a.sessions.saveSwitchSettings(a.sourceId,{...a.settings,mode:'auto'},0);
  a.target.send('текст');await tick();
  const backup=a.calls[0];
  a.quota.codex=80;
  backup.options.onModel!(backup.options.model,'high');
  await expect(backup.options.verifySubscription!()).rejects.toThrow();
  expect(()=>backup.options.onDispatching()).toThrow();
  backup.end(false);await tick();await tick();
  expect(a.calls.map(c=>c.options.model)).toEqual(['opencode-go/backup','main']);
  expect(a.target.switchOffer).toBeNull();
});

test('принятый основной ход сохраняет checkpoint, резервный после рестарта прерван без повтора',async()=>{
  for(const backup of [false,true]) {
    const a=await setup();
    const id=a.target.id;
    if (!backup) a.quota.codex=80;
    await a.sessions.saveSwitchSettings(a.sourceId,{...a.settings,mode:'auto'},0);
    a.target.send('работа');await tick();
    const {options}=a.calls[0];
    options.onSessionId('thread');
    options.onModel!(options.model,'high');
    await options.verifySubscription!();
    options.onDispatching();options.onAccepted();
    expect(a.db.query('SELECT session_id FROM active_turns WHERE session_id=?').get(id)).toBeTruthy();
    if (backup) expect(a.target.events().map(e=>e.type)).toContain('substitute_accepted');
    const b=await setup(a.db,id);
    b.quota.codex=80;
    b.sessions.resumePending();await tick();
    expect(b.calls.length).toBe(backup?0:1);
    if(backup) {
      expect(b.target.events().map(e=>e.type)).toContain('substitute_interrupted');
      expect(b.target.queue.length).toBe(0);
    }
  }
});

test('неизвестный статус Go или неполный снимок Codex не подтверждают расходы',async()=>{
  const {parseOpencodeLimits}=await import('./opencode-limits');
  const meter={status:'unknown',percent:93};
  expect(()=>parseOpencodeLimits({usage:{rolling:meter,weekly:meter,monthly:meter}})).toThrow();
  const primary={usedPercent:93,windowDurationMins:300,resetsAt:Math.floor(Date.now()/1000)+3600};
  const secondary={...primary,windowDurationMins:10080};
  const credits={hasCredits:false,unlimited:false};
  for(const fields of [{primary},{primary,secondary},{primary,credits},{primary,secondary,credits:{}}])
    expect(()=>codexQuota({rateLimits:{limitId:'main',...fields}},'main')).toThrow();
  expect(codexQuota({rateLimits:{limitId:'main',primary,secondary,credits}},'main').left).toBe(7);
});

test('маршрут уже запущенной операции закреплён и при ручном повторе',async()=>{
  const a=await setup();
  const child=await a.sessions.create({folder:'/tmp',harness:'codex',model:'other',reasoning:null});
  child.send('задача');
  const id=child.queue.list()[0].id;
  a.calls[0].end(false);await tick();
  child.configure('codex','replacement',null);
  child.sendQueued(id);
  expect(a.calls).toHaveLength(1);
  expect(child.queue.length).toBe(1);
});

test('ожидание квоты до первого запуска сохраняет восстановление основного хода', async()=>{
  const {target,calls,db,quota}=await setup();
  target.send('работа');
  await tick();
  expect(target.switchOffer?.state).toBe('waiting');
  quota.codex=80;
  target.recheckSwitch();
  await tick();
  const {options}=calls[0];
  options.onSessionId('thread');
  options.onModel!(options.model,'high');
  await options.verifySubscription!();
  options.onDispatching();
  options.onAccepted();
  expect(db.query('SELECT session_id FROM active_turns WHERE session_id=?').get(target.id)).toBeTruthy();
  const restored=await setup(db,target.id);
  restored.quota.codex=80;
  restored.sessions.resumePending();
  await tick();
  expect(restored.calls).toHaveLength(1);
});

test('просроченное фоновое событие освобождает очередь владельца',async()=>{
  const {target,calls,quota}=await setup();
  const jobUntil=Date.now()+150;
  target.queue.add('фоновое событие',[],false,false,undefined,[],{jobUntil});
  target.resumePending();
  await tick();
  expect(target.switchOffer?.expiresAt).toBe(jobUntil);
  target.send('следующее сообщение');
  quota.codex=80;
  await Bun.sleep(160);
  target.recheckSwitch();
  await tick();
  expect(target.switchOffer).toBeNull();
  expect(calls).toHaveLength(1);
  expect(calls[0].text).toContain('следующее сообщение');
  expect(calls[0].text).not.toContain('фоновое событие');
});

test('старая вкладка не восстанавливает отозванное согласие, ожидание Worker имеет приоритет',async()=>{
  const {sessions,target,calls,sourceId,settings}=await setup();
  const worker=await sessions.create({folder:'/tmp',parentId:target.id,harness:'codex',model:'main',reasoning:'high'});
  const first=await sessions.saveSwitchSettings(sourceId,settings,0);
  worker.send('поручение'); await tick();
  const {queueId,version}=worker.switchOffer!;
  sessions.switchDecision({id:worker.id,queueId,version,decision:'wait',clientMessageId:crypto.randomUUID()});
  await tick();
  const auto={...settings,mode:'auto' as const};
  const second=await sessions.saveSwitchSettings(sourceId,auto,first.revision);
  await tick();
  expect(worker.switchOffer?.state).toBe('waiting');
  expect(calls).toHaveLength(0);
  await sessions.saveSwitchSettings(sourceId,{...settings,allowContext:false},second.revision);
  expect(()=>sessions.saveSwitchSettings(sourceId,auto,second.revision)).toThrow('изменилось');
  expect((await sessions.switchSettings(sourceId)).settings.allowContext).toBe(false);
  worker.stop();
});

test('незарегистрированный reasoning не обходит правило пары при запуске Worker',async()=>{
  const {sessions,target,calls,sourceId,settings,quota}=await setup();
  quota.opencode=6;
  await sessions.saveSwitchSettings(sourceId,{...settings,mode:'auto'},0);
  const worker=await sessions.create({folder:'/tmp',parentId:target.id,harness:'codex',model:'main',reasoning:'low'});
  worker.send('поручение');await tick();
  expect(worker.switchOffer?.state).toBe('blocked');
  expect(calls).toHaveLength(0);
  worker.stop();
});

for (const personal of [true,false]) test('#585 временная модель получает историю только своего потока, personal='+personal,async()=>{
  const {sessions,target,calls,sourceId,settings,quota}=await setup();
  quota.codex=80;
  await sessions.saveSwitchSettings(sourceId,{...settings,mode:'auto'},0);
  const send=(text:string,owner:boolean)=>target.send(text, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: owner });
  for(const owner of [true,false]){
    send(owner?'PRIVATE':'TASK',owner);
    await tick();
    const call=calls.at(-1)!;
    call.options.onSessionId(owner?'private-thread':'task-thread');
    call.options.onModel!(call.options.model,'high');
    await call.options.verifySubscription!();
    call.options.onDispatching();
    call.options.onAccepted();
    call.options.onEvent({type:'result',result:owner?'PRIVATE-RESULT':'TASK-RESULT'});
    call.end(true);
    await tick();
  }
  quota.codex=0;
  send('NEXT',personal);
  await tick();
  const backup=calls[2];
  expect(backup.options.resumeId).toBeNull();
  expect(backup.text).toContain(personal?'PRIVATE-RESULT':'TASK-RESULT');
  expect(backup.text).not.toContain(personal?'TASK':'PRIVATE');
  backup.options.onModel!(backup.options.model,'high');
  await backup.options.verifySubscription!();
  backup.options.onDispatching();
  backup.options.onAccepted();
  backup.end(true);
  await tick();
});
