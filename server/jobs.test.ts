import {serveMcp} from './mcp';
import {expect, test} from 'bun:test';
import {openDatabase} from './database';
import {Sessions} from './sessions';
import {dispatcherFor} from './mcp-dispatcher';
import type {Turn,TurnOptions} from './harness';

function setup(db=openDatabase(':memory:')) {
  const calls: {text:string; options:TurnOptions; answer:(text:string)=>void}[]=[];
  const turn:Turn=(options,text)=>new Promise(resolve=>{
    calls.push({text, options, answer(result) {options.onEvent({type:'result',result}); resolve(true);}});
  });
  const sessions=new Sessions(db,{turns:{claude:turn},checkModel:async()=>{},onEvent(){},onChange(){}});
  sessions.load('/tmp/.secretary');
  const root=sessions.get(1);
  function begin(session=root) {
    session.send('выполни задачу');
    const call=calls.at(-1)!;
    call.options.onSessionId('local');
    call.options.onDispatching();
    call.options.onAccepted();
    return call;
  }
  const tools=(id=1)=>dispatcherFor(sessions,id,{}, {reauthorize(){}});
  const create=()=>sessions.create({harness:'claude',model:'test',reasoning:null,folder:'/tmp',parentId:1});
  return {db,sessions,root,begin,tools,create,calls};
}

const tick=()=>Bun.sleep(0);
const args=()=>({id:crypto.randomUUID(),seconds:1800});

test('MCP требует активный ход, отклоняет команды и сохраняет одну квитанцию',async()=>{
  const {tools,begin,create,sessions}=setup();
  const api=tools();
  const job=args();
  await expect(api.execute('job_start',job)).rejects.toThrow();
  begin();
  await expect(api.execute('job_start',{...job,argv:['true']})).rejects.toThrow('policy_unverified');
  const first=await api.execute('job_start',job);
  expect(first.state).toBe('waiting');
  expect(await api.execute('job_start',job)).toEqual(first);
  await expect(api.execute('job_start',{...job,seconds:10})).rejects.toThrow('UUID');
  await expect(api.execute('job_start',args())).rejects.toThrow('capacity_exceeded');
  const child=await create();
  begin(child);
  await expect(tools(child.id).execute('job_read',{id:job.id})).rejects.toThrow();
  await tools(child.id).execute('job_start',args());
  const other=await create();
  begin(other);
  await expect(tools(other.id).execute('job_start',args())).rejects.toThrow('capacity_exceeded');
  sessions.stop(1);
});

for (const report of [false,true]) test('окончание хода ребёнка будит ровно один раз, отчёт '+report,async()=>{
  const {tools,begin,create,calls}=setup();
  const child=await create();
  const parent=begin();
  const task=begin(child);
  const job={...args(),target:child.id};
  await tools().execute('job_start',job);
  parent.answer('NO_REPLY');
  await tick();
  task.answer(report?'готово':'NO_REPLY');
  await tick();
  expect(calls).toHaveLength(3);
  expect(calls[2].text).toContain(report?'готово':job.id);
  calls[2].options.onDispatching();
  calls[2].options.onAccepted();
  expect((await tools().execute('job_read',{id:job.id})).state).toBe('idle');
  calls[2].answer('NO_REPLY');
  await tick();
  expect(calls).toHaveLength(3);
});

test('stop фиксирует отмену и не даёт позднему событию разбудить родителя',async()=>{
  const {sessions,tools,begin,create,calls}=setup();
  const child=await create();
  const parent=begin();
  const task=begin(child);
  const job={...args(),target:child.id};
  await tools().execute('job_start',job);
  sessions.stop(1);
  task.answer('поздно');
  parent.answer('NO_REPLY');
  await tick();
  expect(calls).toHaveLength(2);
  begin();
  expect((await tools().execute('job_read',{id:job.id})).state).toBe('cancelled');
});

for (const expired of [false,true]) test('восстановление таймера после сбоя, срок истёк '+expired,async()=>{
  const before=setup();
  before.begin();
  const job=args();
  await before.tools().execute('job_start',job);
  before.db.run('UPDATE async_jobs SET created=?',[Date.now()-(expired?25:1)*3600000]);
  const after=setup(before.db);
  after.sessions.resumePending();
  await tick();
  expect(after.calls).toHaveLength(expired?0:1);
  if (!expired) {
    expect(after.calls[0].text).toContain(job.id);
    after.calls[0].options.onDispatching();
    const restarted=setup(before.db);
    restarted.sessions.resumePending();
    expect(restarted.calls).toHaveLength(0);
  }
});

test('живой таймер сохраняет событие за сообщением владельца и не перезапускает принятый ход',async()=>{
  const {tools,begin,root,calls,db}=setup();
  const first=begin();
  const job={...args(),seconds:1};
  await tools().execute('job_start',job);
  root.send('уточнение');
  await Bun.sleep(1100);
  expect((await tools().execute('job_read',{id:job.id})).state).toBe('elapsed');
  expect(calls).toHaveLength(1);
  first.answer('NO_REPLY');
  await tick();
  expect(calls[1].text).toContain('уточнение');
  calls[1].options.onDispatching();
  calls[1].options.onAccepted();
  calls[1].answer('ответ');
  await tick();
  expect(calls[2].text).toContain(job.id);
  calls[2].options.onDispatching();
  calls[2].options.onAccepted();
  const after=setup(db);
  after.sessions.resumePending();
  expect(after.calls).toHaveLength(0);
});

test('прерванный дочерний ход не подменяется следующим при восстановлении',async()=>{
  const {create,tools,begin,db}=setup();
  const child=await create();
  begin();
  begin(child);
  const job={...args(),target:child.id};
  await tools().execute('job_start',job);
  const after=setup(db);
  after.begin();
  expect((await after.tools().execute('job_read',{id:job.id})).state).toBe('unknown');
});

test('очередь объединяет совместимые события, убирает просроченные и не возобновляет исчерпанные попытки',()=>{
  const {root,db}=setup();
  const queue=root.queue;
  const add=(ms:number)=>queue.add('событие',[],false,false,undefined,[],{jobUntil:Date.now()+ms});
  add(-1000);
  const ready=[add(60000),add(60000)];
  expect(queue.select('next').items).toEqual(ready);
  expect(queue.length).toBe(2);
  for (const delay of [2000,10000]) {
    queue.recordFailure(ready,'EAGAIN');
    const retry=queue.select('retry');
    expect(retry.items).toEqual(ready);
    expect(retry.delay).toBeGreaterThan(delay-500);
  }
  queue.recordFailure(ready,'EAGAIN');
  expect(setup(db).root.queue.select('resume').items).toEqual([]);
  expect(queue.promote(ready[0].id,[],true)).toBeUndefined();
});

test('локальный MCP проверяет токен и принимает только ожидание без запуска процесса',async()=>{
  const {sessions,begin}=setup();
  const {options}=begin();
  const server=serveMcp(sessions,{port:0,listModels:async()=>[]});
  try {
    const job=args();
    const rpc=(token:string,extra={})=>fetch(server.url+'mcp/1',{
      method:'POST',headers:{Authorization:'Bearer '+token},
      body:JSON.stringify({id:1,method:'tools/call',params:{name:'job_start',arguments:{...job,...extra}}}),
    });
    expect((await rpc('invalid')).status).toBe(401);
    const denied=await (await rpc(options.mcpToken!,{env:{}})).json();
    expect(denied.result.isError).toBe(true);
    const ok=await (await rpc(options.mcpToken!)).json();
    expect(ok.result.content[0].text).toContain(job.id);
    expect(JSON.parse(ok.result.content[0].text)).toMatchObject({id:job.id,state:'waiting'});
  } finally {
    sessions.stop(1);
    server.stop(true);
  }
});

function rpc(server: ReturnType<typeof serveMcp>, session: number, token: string, name: string, args: object) {
  return fetch(server.url+'mcp/'+session, {
    method:'POST', headers:{Authorization:'Bearer '+token},
    body:JSON.stringify({id:1,method:'tools/call',params:{name,arguments:args}}),
  });
}

test('MCP отклоняет старый токен Specialist Claude после перехода к следующему ходу',async()=>{
  const {sessions,create,begin}=setup();
  const specialist=await create();
  const first=begin(specialist);
  first.answer('NO_REPLY');
  await tick();
  const second=begin(specialist);
  const server=serveMcp(sessions,{port:0,listModels:async()=>[]});
  try {
    const job=args();
    const stale=await rpc(server,specialist.id,first.options.mcpToken!,'job_start',job);
    expect(stale.status).toBe(401);
    expect(sessions.db.query('SELECT count(*) AS n FROM async_jobs').get()).toEqual({n:0});
    const current=second.options.mcpToken!;
    expect((await (await rpc(server,specialist.id,current,'list',{})).json()).result.isError).not.toBe(true);
    const started=await (await rpc(server,specialist.id,current,'job_start',job)).json();
    expect(JSON.parse(started.result.content[0].text).id).toBe(job.id);
  } finally {sessions.stop(1);server.stop(true);}
});

test('MCP читает оба результата в объединённом ходе без прав единичного сообщения',async()=>{
  const {sessions,create,begin,tools,root,calls}=setup();
  const child=await create();
  const parent=begin();
  const ids=[crypto.randomUUID(),crypto.randomUUID()];
  for(const id of ids) {
    const task=begin(child);
    await tools().execute('job_start',{id,target:child.id,seconds:60});
    task.answer('NO_REPLY');
    await tick();
  }
  parent.answer('NO_REPLY');
  await tick();
  const combined=calls.at(-1)!;
  for(const id of ids) expect(combined.text).toContain(id);
  combined.options.onDispatching();
  combined.options.onAccepted();
  expect(root.acceptedItem).toBeUndefined();
  const server=serveMcp(sessions,{port:0,listModels:async()=>[]});
  try {
    for(const id of ids) {
      const response=await rpc(server,1,combined.options.mcpToken!,'job_read',{id});
      const {result}=await response.json();
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(result.content[0].text)).toMatchObject({id,state:'idle'});
    }
  } finally {sessions.stop(1);server.stop(true);}
});
