import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { expect,test } from 'bun:test';
import { openDatabase,writeEvent } from './database';
import { geoRequest, geoResponse } from './geo';

const host = 'test-host';
const ask = 'Когда приду домой, напомни купить продукты';
function setup(path=':memory:') {
  const db = openDatabase(path);
  const deviceId = crypto.randomUUID();
  const post = async (data:object,identity='phone',target=host) => {
    const response = await geoResponse(db,host,identity,new Request('https://example.org/api/geo',{
      method:'POST',headers:{'X-Secretary-Host':target,'Content-Type':'application/json'},body:JSON.stringify(data),
    }));
    if (!response.ok) return response.status;
    return response.json();
  };
  const sync = (events:object[]=[],identity='phone',id=deviceId) =>
    post({op:'sync',version:1,name:'Pixel',deviceId:id,events},identity);
  return {db,deviceId,post,sync};
}

test('#204 один телефон получает черновик, только его ACK подтверждает регистрацию',async () => {
  const {db,sync,deviceId} = setup();
  geoRequest(db,'1',ask);
  const [rule] = (await sync()).reminders;
  expect(rule).toMatchObject({deviceId,desired:'active',observed:'pending',text:'Купить продукты'});
  const ack = {eventId:'a',id:rule.id,rev:rule.rev,kind:'registered',seq:1,placeVersion:1};
  expect(await sync([ack],'other')).toBe(409);
  expect(await sync([ack],'other',crypto.randomUUID())).toBe(409);
  for (let i=0;i<2;i++) {
    const snapshot = await sync([ack]);
    expect(snapshot.acked).toEqual(['a']);
    expect(snapshot.reminders[0]).toMatchObject({observed:'registered',placeVersion:1});
  }
});

test('#204 отмена после правки не теряет офлайн-показ прежней версии', async () => {
  const {db,sync,post} = setup();
  await sync();
  geoRequest(db,'1',ask);
  const [{id,rev}] = (await sync()).reminders;
  const edit = {op:'edit',id,rev,text:'Молоко'};
  const updated = (await post(edit)).reminders[0];
  expect(updated.text).toBe('Молоко');
  expect(await post(edit)).toBe(409);
  expect((await post({op:'cancel',id,rev:updated.rev})).reminders[0]).toMatchObject({desired:'cancel',observed:'pending'});
  const event = {id,rev,kind:'registered',seq:1,eventId:'a',placeVersion:1};
  expect((await sync([event])).reminders[0].observed).toBe('pending');
  const fired = {...event,seq:2,eventId:'b',kind:'fired'};
  const posted = {...event,seq:3,eventId:'c',kind:'posted'};
  expect((await sync([posted,fired])).reminders[0]).toMatchObject({observed:'posted',desired:'cancel'});
  expect(await sync([{...posted,kind:'armed'}])).toBe(409);
});

test('#204 два телефона требуют выбора, шестое правило остаётся черновиком, забывание охватывает все связанные',async () => {
  const {db,sync,post,deviceId} = setup();
  await sync();
  const other = crypto.randomUUID();
  await sync([],'second',other);
  for (let i=0;i<6;i++) geoRequest(db,String(i),ask);
  const list = async () => (await geoResponse(db,host,'pc',new Request('https://example.org/api/geo',{headers:{'X-Secretary-Host':host}}))).json();
  const rules = (await list()).reminders;
  expect((await sync()).reminders).toHaveLength(0);
  for (const [i,{id,rev}] of rules.entries()) {
    const result = await post({op:'assign',deviceId,id,rev});
    if (i===5) expect(result).toBe(409);
    else expect(result.reminders[i].desired).toBe('active');
  }
  expect((await sync([],'second',other)).reminders).toHaveLength(0);
  const [{id,rev}] = (await sync()).reminders;
  expect(await post({op:'assign',deviceId:other,id,rev})).toBe(409);
  await post({op:'forget',id,rev});
  expect((await sync()).reminders.map((r:any)=>r.desired)).toEqual(Array(5).fill('forget'));
});

test('#204 неподдерживаемые условия, уточнения и неоднозначная отмена',async () => {
  const {db,sync} = setup();
  await sync();
  expect(geoRequest(db,'0',ask+' после шести')).toContain('один раз');
  expect((await sync()).reminders).toHaveLength(0);
  geoRequest(db,'1',ask);
  writeEvent(db,1,{type:'user',clientMessageId:'1',message:{content:ask}});
  geoRequest(db,'2','Лучше напомни купить молоко');
  expect((await sync()).reminders[0].text).toBe('Купить молоко');
  geoRequest(db,'3',ask);
  expect(geoRequest(db,'4','Отмени про купить')).toContain('Какое');
  expect(geoRequest(db,'5','Отмени про продукты')).toContain('ещё может');
  expect((await sync()).reminders.map((r:any)=>r.desired)).toEqual(['cancel','active']);
  expect(geoRequest(db,'6','Забудь дом')).toContain('подтверди');
});

test('#204 отзыв дома сохраняет факт показа и отвергает старую регистрацию, до очистки нельзя назначать новые правила',async () => {
  const {db,sync,post} = setup();
  await sync();
  geoRequest(db,'1',ask);
  const [{id,rev}] = (await sync()).reminders;
  const event = {id,rev,kind:'registered',seq:1,eventId:'a',placeVersion:1};
  await sync([event,{...event,kind:'posted',eventId:'b',seq:2}]);
  await post({op:'forget',id,rev});
  geoRequest(db,'2',ask);
  const rules = (await sync([{...event,eventId:'c',seq:3}])).reminders;
  expect(rules).toHaveLength(1);
  expect(rules[0]).toMatchObject({observed:'posted',desired:'forget',placeVersion:0});
  const result = await sync([{id,rev:rules[0].rev,eventId:'d',seq:4,kind:'forgotten'}]);
  expect(result.reminders).toHaveLength(0);
  expect(result.acked).toEqual(['d']);
  expect((await sync()).reminders).toHaveLength(0);
});

test('#204 привязка и ACK изолированы по Host, ошибки в пакете не оставляют частичных изменений',async () => {
  const {db,sync,post,deviceId} = setup();
  expect(await post({op:'sync',version:1,deviceId,name:'X',events:[]},'phone','wrong')).toBe(409);
  geoRequest(db,'1',ask);
  const [{id,rev}] = (await sync()).reminders;
  const ack = {eventId:'a',id,rev,kind:'registered',seq:1,placeVersion:1};
  expect(await sync([ack,{...ack,id:'unknown',eventId:'b'}])).toBe(409);
  expect((await sync()).reminders[0].observed).toBe('pending');
  expect(await sync([{...ack,lat:50,lng:60}])).toBe(409);
  expect((await sync([ack])).acked).toEqual(['a']);
  expect(await sync([{...ack,kind:'armed',seq:2,eventId:'b',placeVersion:undefined}],'phone',crypto.randomUUID())).toBe(409);
});

test('#204 ответ о состоянии ссылается на последнее подтверждение телефона', async () => {
  const {db,sync} = setup();
  await sync();
  geoRequest(db,'1',ask);
  const [{id,rev}] = (await sync()).reminders;
  await sync([{id,rev,kind:'registered',seq:1,eventId:'a',placeVersion:1},{id,rev,kind:'armed',seq:2,eventId:'b'}]);
  writeEvent(db,1,{type:'user',clientMessageId:'1',message:{content:ask}});
  expect(geoRequest(db,'2','А ты поставил?')).toContain('Жду возвращения домой');
  expect(geoRequest(db,'3',ask)).toContain('Жду подтверждения телефона');
});

test('#204 старое подтверждение удаления не должно стереть следующий дом', async () => {
  const {db,sync,post} = setup();
  await sync();
  geoRequest(db,'1',ask);
  const [{id,rev}] = (await sync()).reminders;
  const forgotten = (await post({op:'forget',id,rev})).reminders[0];
  await sync([{id,rev:forgotten.rev,eventId:'erased',seq:1,kind:'forgotten'}]);
  geoRequest(db,'2',ask);
  expect(await post({op:'forget',id,rev:forgotten.rev})).toBe(409);
  expect((await sync()).reminders[0].desired).toBe('active');
});

test('#204 получение fired без отмены завершает правило, не посылая телефону отмену',async () => {
  const {db,sync} = setup();
  await sync();
  geoRequest(db,'1',ask);
  const [{id,rev}] = (await sync()).reminders;
  const event = {id,rev,kind:'fired',seq:1,eventId:'a'};
  expect((await sync([event])).reminders[0].desired).toBe('complete');
  expect((await sync([{...event,seq:2,eventId:'b',kind:'posted'}])).reminders[0].desired).toBe('complete');
});

test('#204 повторная установка с прежней авторизацией не наследует правил и отключает прежний UUID',async () => {
  const {db,sync} = setup();
  await sync();
  geoRequest(db,'1',ask);
  const next = crypto.randomUUID();
  expect((await sync([],'phone',next)).reminders).toEqual([]);
  expect(await sync()).toBe(409);
  geoRequest(db,'2',ask);
  expect((await sync([],'phone',next)).reminders).toHaveLength(1);
});

test('#204 офис меняет место одного правила без изменения общего дома',async () => {
  const {db,sync,post} = setup();
  await sync();
  geoRequest(db,'1',ask);
  const [{id,rev}] = (await sync()).reminders;
  const registered = {id,rev,kind:'registered',seq:1,eventId:'home',placeVersion:11};
  await sync([registered]);
  writeEvent(db,1,{type:'user',clientMessageId:'1',message:{content:ask}});
  expect(geoRequest(db,'2','Я имел в виду офис')).toContain('офис');
  const [office] = (await sync()).reminders;
  expect(office).toMatchObject({id,placeId:'office',placeVersion:0,observed:'pending',rev:rev+1});
  await sync([{...registered,rev:office.rev,seq:2,eventId:'office',placeVersion:22}]);
  writeEvent(db,1,{type:'user',clientMessageId:'2',message:{content:'Я имел в виду офис'}});
  await sync([{id,rev:office.rev,seq:3,eventId:'armed',kind:'armed'}]);
  expect(geoRequest(db,'status','А ты поставил?')).toContain('в офис');
  geoRequest(db,'3',ask);
  const [home] = (await sync()).reminders;
  expect(home).toMatchObject({placeId:'home',placeVersion:11});
  await post({op:'forget',id:home.id,rev:home.rev});
  expect((await sync()).reminders[1]).toMatchObject({desired:'active',placeId:'office',placeVersion:22});
});

test('#204 отмена после fired до notify подтверждается, после posted сохраняется факт показа',async () => {
  for (const phase of ['fired','posted']) {
    const {db,sync,post} = setup();
    await sync();
    geoRequest(db,'1',ask);
    const [{id,rev}] = (await sync()).reminders;
    const [cancel] = (await post({op:'cancel',id,rev})).reminders;
    await sync([{id,rev,kind:phase,seq:1,eventId:'a'}]);
    const snapshot = await sync([{id,rev:cancel.rev,kind:'cancelled',seq:2,eventId:'b'}]);
    expect(snapshot.reminders[0].observed).toBe(phase==='posted'?'posted':'cancelled');
  }
});

test('#204 владелец может отменить доставку при заблокированном канале после fired',async () => {
  const {db,sync,post} = setup();
  await sync();
  geoRequest(db,'1',ask);
  const [{id,rev}] = (await sync()).reminders;
  await sync([{id,rev,kind:'fired',seq:1,eventId:'a'},{id,rev,kind:'paused',reason:'channel',seq:2,eventId:'b'}]);
  const result = await post({op:'cancel',id,rev});
  expect(result.reminders[0]).toMatchObject({desired:'cancel',observed:'pending'});
});

test('#204 при нескольких правилах уточнение меняет карточку предшествующего поручения', async () => {
  const {db,sync} = setup();
  await sync();
  geoRequest(db,'1',ask);
  geoRequest(db,'2','Когда приду домой, напомни взять документы');
  writeEvent(db,1,{type:'user',clientMessageId:'2',message:{content:'Когда приду домой, напомни взять документы'}});
  geoRequest(db,'3','Я имел в виду офис');
  writeEvent(db,1,{type:'user',clientMessageId:'3',message:{content:'Я имел в виду офис'}});
  geoRequest(db,'4','Лучше напомни взять договор');
  expect((await sync()).reminders).toMatchObject([
    {text:'Взять договор',placeId:'office'}, {text:'Купить продукты',placeId:'home'},
  ]);
});

test('#204 обновление схемы пилота сохраняет прежнюю карточку, позволяет уточнение и повторную установку', async () => {
  const folder = mkdtempSync(tmpdir()+'/geo-migrate-');
  try {
    const path = folder+'/test.sqlite';
    const old = new Database(path);
    old.run('CREATE TABLE geo_devices(deviceId TEXT PRIMARY KEY,identity TEXT UNIQUE NOT NULL,name TEXT NOT NULL,placeVersion INTEGER DEFAULT 0)');
    old.run("INSERT INTO geo_devices VALUES('old','phone','Test',0)");
    old.run(`CREATE TABLE geo_rules(id TEXT PRIMARY KEY, source TEXT UNIQUE NOT NULL,text TEXT NOT NULL,
      rev INTEGER DEFAULT 1,deviceId TEXT,placeId TEXT DEFAULT 'home',placeVersion INTEGER DEFAULT 0,
      desired TEXT DEFAULT 'active',observed TEXT DEFAULT 'pending',reason TEXT,lastAckAt INTEGER,seq INTEGER DEFAULT 0)`);
    old.run("INSERT INTO geo_rules(id,source,text,deviceId) VALUES('test','1','Продукты','old')");
    old.close();
    const {db,sync} = setup(path);
    writeEvent(db,1,{type:'user',clientMessageId:'1',message:{content:ask}});
    expect(geoRequest(db,'2','Лучше напомни взять хлеб')).toContain('подтверждения');
    expect((await sync()).reminders).toEqual([]);
    db.close();
  } finally { rmSync(folder,{recursive:true,force:true}); }
});
