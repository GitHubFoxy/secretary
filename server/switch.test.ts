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
  return {calls,sessions,target,settings,db,quota,provider};
}

test('решение связано с версией и UUID, одно поручение без смены настроек и чужого resume',async()=>{
  const {sessions,target,settings,calls,quota}=await setup();
  const id=target.id;
  expect((await sessions.switchSettings(id)).settings.reserve).toBeNull();
  const saved=await sessions.saveSwitchSettings(id,settings);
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
  await a.sessions.saveSwitchSettings(id,{...a.settings,mode:'auto',reserve:null});
  a.target.send('текст');await tick();
  expect(a.target.switchOffer?.state).toBe('waiting');
  expect(a.calls).toHaveLength(0);
  const b=await setup(a.db,id);
  expect((await b.sessions.switchSettings(id)).settings.reserve).toBeNull();
  b.quota.opencode=6;
  await b.sessions.saveSwitchSettings(id,{...b.settings,mode:'auto'});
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
  await a.sessions.saveSwitchSettings(a.target.id,{...a.settings,mode:'auto'});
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
  await a.sessions.saveSwitchSettings(id,a.settings);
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
    await a.sessions.saveSwitchSettings(id,a.settings);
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
    await a.sessions.saveSwitchSettings(id,{...a.settings,mode:'auto'});
    a.target.send('текст');await tick();
    const {options,end}=a.calls[0];
    if (dispatched) {
      options.onModel!('opencode-go/backup','high');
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
  for(const s of [a.target,other]) await a.sessions.saveSwitchSettings(s.id,{...a.settings,mode:'auto'});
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
  await a.sessions.saveSwitchSettings(a.target.id,{...a.settings,mode:'auto'});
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
  const {sessions,target,settings,calls}=await setup();
  await sessions.saveSwitchSettings(target.id,{...settings,mode:'auto'});
  const jobUntil = Date.now()+120000;
  target.queue.add('событие завершения',[],false,false,undefined,[],{jobUntil});
  target.resumePending();
  await tick();
  expect(calls).toHaveLength(0);
  expect(target.switchOffer).toMatchObject({state:'waiting',candidate:null,expiresAt:jobUntil});
  sessions.stop(target.id);
});
