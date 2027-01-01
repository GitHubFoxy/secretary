import { GeminiSession } from './vercel-gemini';
import { liveTestClock } from './test-fixtures/live-test-clock';
import { openDatabase } from './database';
import { LiveChat } from './live-chat';
import { VoiceTools } from './voice-tools';
import {expect, test} from 'bun:test';
import {LiveBridge} from './live-bridge';
import type {LiveTasks} from './live-tasks';

function fixture() {
  const events:any[] = [], sent:any[] = [], turns:any[] = [], runs:any[] = [];
  const tasks = {
    list:()=>[{id:43,name:'Календарь'}],
    run(...args:any[]) { runs.push(args); return {task:43,status:'running'}; },
  } as unknown as LiveTasks;
  const bridge = new LiveBridge(tasks,e=>sent.push(e),e=>events.push(e),e=>turns.push(e));
  const say = (delta:string)=>bridge.receive({type:'session.input_transcript.delta',delta});
  const delegate = (id:string,target='client')=>bridge.receive({type:'session.delegation.created',delegation:{id,target}});
  return {bridge,events,sent,turns,runs,say,delegate};
}

test('нельзя выполнить команду модели без одобрения, повторно или после закрытия',async()=>{
  const {bridge,events,runs,say,delegate} = fixture();
  delegate('empty');
  say('Отмени задачу ');
  say('43');
  delegate('foreign','other');
  expect(events).toHaveLength(0);
  delegate('ok');
  delegate('ok');
  expect(events).toHaveLength(1);
  const proposal = events[0];
  expect(proposal).toMatchObject({text:'Отмени задачу 43',action:'cancel',task:43});
  await expect(bridge.decide({...proposal,task:999})).rejects.toThrow();
  await expect(bridge.decide({...proposal,token:'wrong'})).rejects.toThrow();
  expect(runs).toHaveLength(0);
  await bridge.decide({...proposal,action:'reject'});
  await expect(bridge.decide(proposal)).rejects.toThrow();
  say('Новая задача');
  delegate('later');
  const late = events.at(-1);
  bridge.close();
  await expect(bridge.decide(late)).rejects.toThrow();
  expect(runs).toHaveLength(0);
});

test('прямой голос передаёт ровно разрешённое действие и сохраняет обе стороны разговора',async()=>{
  const {bridge,events,runs,say,delegate,turns} = fixture();
  say('Уточни формулировку');
  delegate('follow');
  const proposal = events[0];
  await bridge.decide({...proposal,task:43,text:'Только за вчера'});
  expect(runs).toHaveLength(1);
  expect(runs[0].slice(0,3)).toEqual(['followup',43,'Только за вчера']);
  bridge.receive({type:'session.output_transcript.delta',delta:'Принято'});
  bridge.close();
  expect(turns[0].message.content).toBe('Уточни формулировку');
  expect(turns.at(-1).result).toBe('Принято');
});

test('изменения статуса не запускают ответ модели ни в тишине, ни в разговоре, ни после закрытия',()=>{
  const {bridge,events,sent,turns} = fixture();
  bridge.progress(43,'running');
  expect(events.at(-1)).toMatchObject({kind:'task'});
  bridge.receive({type:'session.output_transcript.delta',delta:'Рассказываю'});
  bridge.progress(43,'idle');
  bridge.progress(99,'idle');
  expect(events).toHaveLength(2);
  expect(sent).toHaveLength(0);
  expect(turns).toHaveLength(0);
  bridge.close();
  bridge.progress(43,'stopped');
  expect(events).toHaveLength(2);
  expect(sent).toHaveLength(0);
  expect(turns).toEqual([{type:'result',liveTranscript:true,result:'Рассказываю'}]);
});

test('подтверждение статуса не передаёт технические данные и секреты', async () => {
  const sent:any[] = [], events:any[] = [];
  let status = 'completed';
  let result = 'token=synthetic';
  const tasks = {
    list:()=>[{id:43,name:'Задача'}],
    run:()=>({task:43,status,progress:'internal',error:'private',result}),
  } as unknown as LiveTasks;
  const bridge = new LiveBridge(tasks,e=>sent.push(e),e=>events.push(e),()=>{});
  async function ask(id:string) {
    bridge.receive({type:'session.input_transcript.delta',delta:'Статус 43'});
    bridge.receive({type:'session.delegation.created',delegation:{id,target:'client'}});
    await bridge.decide(events.at(-1));
    const preview = events.at(-1);
    expect(preview.preview).toBeString();
    await bridge.decide(preview);
    expect(sent.at(-1).content).toBe(preview.preview);
    return JSON.parse(sent.at(-1).content);
  }
  expect(await ask('s1')).toEqual({task:43,status:'completed',withheld:true});
  result = 'ответ '.repeat(500);
  expect(await ask('s2')).toEqual({task:43,status:'completed',result:result.slice(0,2000),truncated:true});
  for (status of ['blocked','failed','delivery_uncertain']) expect(await ask(status)).toEqual({task:43,status});
  result = 'Готово';
  for (status of ['reported','succeeded'])
    expect(await ask(status)).toEqual({task:43,status,result,truncated:false});
  bridge.close();
});

test('подтверждение закреплено за тредом, папкой и машиной без подстановки Host',async()=>{
  const events:any[] = [], sends:any[] = [];
  let node='mac';
  let folder='/demo';
  const chat = {
    threads:()=>[{id:1,node:null,folder:'/host'},{id:4,node,folder}],
    claim:()=>true,
    send:(...args:any[])=>{ sends.push(args); return 'OK'; },
  };
  const bridge = new LiveBridge({list:()=>[]} as unknown as LiveTasks,()=>{},e=>events.push(e),()=>{},chat as any);
  const clock = liveTestClock();
  try {
    bridge.receive({type:'session.input_transcript.delta',delta:'В чат: проверь версию'});
    bridge.receive({type:'session.delegation.created',delegation:{id:'req',target:'client'}});
    clock.advance(2000);
  } finally { clock.restore(); }
  const {token,text,action} = events[0];
  const cmd={token,text,action,task:0,thread:4};
  for (const thread of [undefined,99]) await expect(bridge.decide({...cmd,thread})).rejects.toThrow();
  await expect(bridge.decide({...cmd,action:'start'})).rejects.toThrow();
  node='other';
  await expect(bridge.decide(cmd)).rejects.toThrow();
  node='mac';
  folder='/other';
  await expect(bridge.decide(cmd)).rejects.toThrow();
  expect(sends).toHaveLength(0);
  folder='/demo';
  await bridge.decide(cmd);
  expect(sends).toEqual([[text,'req',4]]);
  bridge.close();
});

test('несколько чисел не выбирают адресата отмены', () => {
  const {bridge,say,delegate,events}=fixture();
  say('Отмени задачу номер 43, которую я давал 5 минут назад');
  delegate('ambiguous');
  expect(events.at(-1)).toMatchObject({action:'cancel',task:0});
  bridge.close();
});

test('замена отчёта после просмотра требует нового подтверждения', async () => {
  let report='Первый';
  const events:any[]=[],sent:any[]=[];
  const chat={threads:()=>[],read:()=>report};
  const bridge=new LiveBridge({list:()=>[]} as unknown as LiveTasks,e=>sent.push(e),e=>events.push(e),()=>{},chat as any);
  bridge.receive({type:'session.input_transcript.delta',delta:'Прочти последний отчёт'});
  bridge.receive({type:'session.delegation.created',delegation:{id:'ask',target:'client'}});
  await bridge.decide(events.at(-1));
  const preview=events.at(-1);
  expect(preview.preview).toContain('Первый');
  report='Второй';
  await bridge.decide(preview);
  expect(sent).toHaveLength(0);
  expect(events.at(-1).preview).toContain('Второй');
  await expect(bridge.decide(preview)).rejects.toThrow();
  await bridge.decide(events.at(-1));
  expect(sent).toHaveLength(1);
  expect(sent[0].content).toContain('Второй');
  bridge.close();
});

test('короткое перебивание не создаёт поручение, отмену или ответ провайдеру', () => {
  const {bridge,say,delegate,events,runs,sent}=fixture();
  say('Стоп!');
  delegate('interrupt');
  expect([events,runs,sent]).toEqual([[],[],[]]);
  say('Что в отчёте об отмене заказа?');
  delegate('read');
  expect(events.at(-1).action).toBe('report');
  bridge.close();
});

test('ответ об отчёте не пропускает соседние факты в звук и историю', async () => {
  const events:any[]=[],turns:any[]=[];
  const chat={threads:()=>[],read:()=> 'Отчёт #2: Столица Франции — Париж.'};
  const bridge=new LiveBridge({list:()=>[]} as unknown as LiveTasks,()=>{},e=>events.push(e),e=>turns.push(e),chat as any);
  const delta=(delta:string)=>bridge.receive({type:'session.output_transcript.delta',delta});
  const audio=()=>bridge.receive({type:'session.output_audio.delta',delta:Buffer.alloc(960,10).toString('base64')});
  async function ask(id:string) {
    bridge.receive({type:'session.input_transcript.delta',delta:'Что в последнем отчёте?'});
    bridge.receive({type:'session.delegation.created',delegation:{id,target:'client'}});
    await bridge.decide(events.at(-1));
    await bridge.decide(events.at(-1));
  }
  await ask('mixed');
  audio();
  delta('Столица Франции — Париж.');
  delta(' Ещё Рим и 120 минут.');
  audio();
  await Bun.sleep(850);
  expect(events.filter(e=>e.kind==='liveAudio')).toHaveLength(0);
  await ask('interrupted');
  audio();
  delta('Столица Франции — Париж.');
  await ask('clean');
  audio();
  delta('Столица');
  delta(' ');
  delta('Франции — Париж.');
  expect(events.filter(e=>e.kind==='liveAudio')).toHaveLength(0);
  await Bun.sleep(850);
  expect(events.filter(e=>e.kind==='liveAudio')).toHaveLength(1);
  delta(' Рим.');
  audio();
  bridge.close();
  expect(events.filter(e=>e.kind==='liveAudio')).toHaveLength(1);
  expect(JSON.stringify(turns)).not.toMatch(/Рим|120/);
  expect(turns.filter(t=>t.result===chat.read())).toHaveLength(3);
});

test('GPT-Live может завершить список из отчёта точкой', async () => {
  const events:any[]=[];
  const chat={threads:()=>[],read:()=> 'Отчёт #2: Парк Победы, Парк Горького'};
  const bridge=new LiveBridge({list:()=>[]} as unknown as LiveTasks,()=>{},e=>events.push(e),()=>{},chat as any);
  bridge.receive({type:'session.input_transcript.delta',delta:'Что в последнем отчёте'});
  bridge.receive({type:'session.delegation.created',delegation:{id:'parks',target:'client'}});
  await bridge.decide(events.at(-1));
  await bridge.decide(events.at(-1));
  bridge.receive({type:'session.output_audio.delta',delta:Buffer.alloc(960,10).toString('base64')});
  for (const delta of [' Парк',' Победы',',',' Парк',' Горь','кого.'])
    bridge.receive({type:'session.output_transcript.delta',delta});
  await Bun.sleep(850);
  bridge.close();
  expect(events.filter(e=>e.kind==='liveAudio')).toHaveLength(1);
});

test('Cascade предлагает исходный ASR один раз, выполняет только исправленный текст', async () => {
  const {bridge,events,runs,sent,turns} = fixture();
  bridge.offerRequest('asr','Уточни задачу 43');
  bridge.offerRequest('asr','Другое');
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({kind:'proposal',text:'Уточни задачу 43',action:'followup',task:43});
  expect([runs,sent,turns]).toEqual([[],[],[]]);
  await bridge.decide({...events[0],text:'Добавь пятницу'});
  expect(runs).toEqual([['followup',43,'Добавь пятницу','live:asr']]);
  expect(sent).toEqual([{type:'session.commentary.append',delegation_id:'asr',content:'{"task":43,"status":"running"}'}]);
  bridge.close();
  bridge.offerRequest('late','Позвони');
  expect(events.map(e=>e.kind)).toEqual(['proposal','dismiss','task']);
  expect(turns).toEqual([{type:'result',result:'Поручение №43 · в работе',liveTranscript:true}]);
});

test('память и инструменты запрашиваются через подтверждённое сообщение Secretary', async () => {
  const events:any[] = [], sent:any[] = [], messages:any[] = [];
  const chat = {threads:()=>[{id:1}],claim:()=>true,send:(...args:any[])=>{messages.push(args);return 'Принято'}};
  const bridge = new LiveBridge({list:()=>[]} as any,e=>sent.push(e),e=>events.push(e),()=>{},chat as any);
  for (const text of ['Что ты помнишь обо мне?', 'Обнови память', 'Используй инструмент календаря']) {
    bridge.offerRequest(text,text);
    const proposal = events.at(-1);
    expect(proposal.action).toBe('secretary');
    expect(messages.length).toBe(sent.length);
    await bridge.decide({...proposal,thread:1});
    expect(messages.at(-1)).toEqual([text,text,1]);
    expect(JSON.parse(sent.at(-1).content)).toEqual({action:'secretary',data:'Принято'});
  }
  bridge.close();
});

function toolFixture() {
  const events:any[] = [], sent:any[] = [], turns:any[] = [], calls:any[] = [];
  const result = Promise.withResolvers<string>();
  const tools = {
    schemas:()=>[{name:'receipt'}],
    suggest:(text:string)=>text==='Ты отправил?' ? {name:'receipt',args:{}} : undefined,
    execute:async (...args:any[])=>{ calls.push(args); return result.promise; },
  };
  const chat = {threads:()=>[],claim:()=>true,read:()=> 'История'};
  const bridge = new LiveBridge({list:()=>[]} as any,e=>sent.push(e),e=>events.push(e),e=>turns.push(e),chat as any,tools);
  return {bridge,events,sent,turns,calls,result};
}

test('квитанция через Native только после решения владельца, ответ — обычный текст', async () => {
  const {bridge,events,sent,turns,calls,result} = toolFixture();
  bridge.receive({type:'session.input_transcript.delta',delta:'Ты отправил?'});
  bridge.receive({type:'session.delegation.created',delegation:{id:'check',target:'client'}});
  const proposal = events[0];
  expect(proposal).toMatchObject({action:'tool',tools:[{name:'receipt'}],tool:{name:'receipt',args:{}}});
  bridge.receive({type:'session.output_audio.delta',delta:'premature'});
  expect(events).toHaveLength(1);
  expect([calls,sent]).toEqual([[],[]]);
  const decision = {token:proposal.token,action:'tool' as const,name:'receipt',args:{task:12}};
  await expect(bridge.decide({...decision,args:[] as any})).rejects.toThrow();
  const running = bridge.decide(decision);
  await expect(bridge.decide(decision)).rejects.toThrow();
  expect(sent).toEqual([]);
  const message = 'Доставка не подтверждена. Повтори отправку.';
  result.resolve(message);
  await running;
  expect(calls).toEqual([['check','receipt',{task:12},expect.any(Function)]]);
  expect(events.at(-1)).toEqual({kind:'task',message});
  expect(turns.at(-1)).toEqual({type:'result',liveTranscript:true,result:message});
  expect(sent).toEqual([{type:'session.commentary.append',delegation_id:'check',content:message}]);
  bridge.close();
});

test('нельзя заменить подтверждение истории инструментом',async()=>{
  const {bridge,events,calls} = toolFixture();
  bridge.offerRequest('context','История');
  await bridge.decide(events[0]);
  const preview = events.at(-1);
  expect(preview.preview).toContain('История');
  await expect(bridge.decide({token:preview.token,action:'tool',name:'receipt',args:{}})).rejects.toThrow();
  expect(calls).toEqual([]);
  bridge.close();
});

for (const end of ['pause','close'] as const) test('поздний результат инструмента после '+end,async()=>{
  const {bridge,events,sent,turns,result} = toolFixture();
  bridge.offerRequest('check','Ты отправил?');
  const running = bridge.decide({token:events[0].token,action:'tool',name:'receipt',args:{}});
  bridge[end]();
  result.resolve('Поздний ответ');
  await running;
  expect([sent,turns]).toEqual([[],[]]);
  expect(events.map(e=>e.kind)).toEqual(['proposal','dismiss']);
  bridge.close();
});

test('после паузы старое решение недействительно и не блокирует новый запрос',async()=>{
  const {bridge,events,calls} = toolFixture();
  bridge.offerRequest('old','Ты отправил?');
  const {token} = events[0];
  bridge.pause();
  expect(events.at(-1)).toEqual({kind:'dismiss',token});
  bridge.offerRequest('new','Ты отправил?');
  await expect(bridge.decide({token,action:'tool',name:'receipt',args:{}})).rejects.toThrow();
  expect(events.at(-1).kind).toBe('proposal');
  expect(calls).toEqual([]);
  bridge.close();
});

test('подтверждённое действие проходит через мост один раз даже при повторе после реконнекта', async()=>{
  const db = openDatabase(':memory:');
  const chat = new LiveChat({list:()=>[]} as any,db);
  const calls:string[] = [];
  const tools = new VoiceTools(db,chat,{
    schemas:()=>[{name:'list',description:'',inputSchema:{properties:{},required:[]}}],
    async execute(name){ calls.push(name); return []; },
  },()=>{});
  try {
    for(let i=0;i<2;i++){
      const events:any[] = [];
      const bridge = new LiveBridge({list:()=>[]} as any,()=>{},event=>events.push(event),()=>{},chat,tools);
      try {
        bridge.offerRequest('same-request','Список специалистов');
        const {token,tool} = events[0];
        await bridge.decide({token,action:'tool',...tool});
        expect(calls).toEqual(['list']);
      } finally { bridge.close(); }
    }
  } finally { db.close(); }
});

test('содержимое и ошибки диспетчера не попадают в голосовой канал', async()=>{
  const db = openDatabase(':memory:');
  const chat = new LiveChat({list:()=>[]} as any,db);
  const marker = 'private-test-marker';
  const display:string[] = [];
  const tools = new VoiceTools(db,chat,{
    schemas:()=>[{name:'list',description:'',inputSchema:{properties:{},required:[]}}],
    async execute(){
      if (display.length) throw new Error(marker);
      return {value:marker};
    },
  },text=>display.push(text));
  const events:any[] = [];
  const bridge = new LiveBridge({list:()=>[]} as any,e=>events.push(e),e=>events.push(e),e=>events.push(e),chat,tools);
  try {
    for(const id of ['ok','error']){
      bridge.offerRequest(id,'Список специалистов');
      const {token,tool} = events.at(-1);
      await bridge.decide({token,action:'tool',...tool});
    }
    expect(display).toHaveLength(1);
    expect(display[0]).toContain(marker);
    expect(JSON.stringify(events)).not.toContain(marker);
    expect(JSON.stringify(events)).toContain('Нет подтверждения действия');
  } finally { bridge.close(); db.close(); }
});

test('неопределённая доставка отображается без озвучки и без подтверждения успеха',()=>{
  const {bridge,events,sent} = fixture();
  bridge.progress(43,'delivery_uncertain');
  expect(events).toEqual([{kind:'task',message:'Поручение №43 · доставка не подтверждена'}]);
  expect(sent).toHaveLength(0);
  bridge.close();
});

test('после паузы нельзя подменить обычное поручение вызовом инструмента',async()=>{
  const {bridge,events,calls} = toolFixture();
  bridge.offerRequest('ordinary','Проверь календарь');
  const {token} = events[0];
  bridge.pause();
  await expect(bridge.decide({token,action:'tool',name:'receipt',args:{}})).rejects.toThrow();
  expect(calls).toEqual([]);
  bridge.close();
});

test('диктовка без делегирования не превращает текст в команду и сбрасывается при отмене, таймауте и паузе',async()=>{
  const clock = liveTestClock();
  const {bridge,say,delegate,events,runs,sent} = fixture();
  try {
    say('В чат.');
    bridge.receive({type:'session.output_transcript.delta',delta:'Что передать?'});
    say('Отмени задачу 43');
    clock.advance(2000);
    const draft = events.at(-1);
    expect(draft).toMatchObject({kind:'proposal',action:'secretary',text:'Отмени задачу 43'});
    await bridge.decide({...draft,action:'reject'});
    expect(sent).toEqual([]);
    for (const reset of ['stop','timeout','pause']) {
      say('Передай в чат!');
      clock.advance(2000);
      if (reset==='stop') { say('Стоп'); clock.advance(2000); }
      if (reset==='timeout') clock.advance(60000);
      if (reset==='pause') bridge.pause();
      say('Отмени задачу 43');
      delegate(reset);
      const proposal = events.at(-1);
      expect(proposal.action).toBe('cancel');
      await bridge.decide({...proposal,action:'reject'});
    }
    expect(runs).toEqual([]);
  } finally { bridge.close(); clock.restore(); }
});

for (const name of ['send','read','stop','delivery','schedule_add']) test(name+' проверяет адресата из предпросмотра до передачи диспетчеру',async()=>{
  const db = openDatabase(':memory:');
  const target = {id:4,parent_id:1,folder:'/project',node_id:'mac',hidden:false};
  const rows = [target,{...target,id:1,secretary:true},{...target,id:5}];
  const chat = new LiveChat({list:()=>rows} as any,db);
  const events:any[] = [], calls:any[] = [];
  const tasks = {list:()=>[{id:5,name:'Звонок'}]};
  const tools = {
    schemas:()=>[{name}],
    suggest:(text:string)=>name==='delivery' ? {name,args:{},requiresTarget:text!=='Ты отправил?'} : undefined,
    async execute(...args:any[]) { calls.push(args); return 'Принято'; },
  };
  const bridge = new LiveBridge(tasks as any,()=>{},e=>events.push(e),()=>{},chat,tools);
  try {
    bridge.offerRequest('request','Выбрать специалиста');
    const {token} = events[0];
    if (name==='delivery')
      await expect(bridge.decide({token,action:'tool',name,args:{}})).rejects.toThrow('адресата');
    const params = (id:number)=>name==='schedule_add' ? {session_id:id} : {id};
    const decide = (id:number)=>bridge.decide({token,action:'tool',name,args:params(id)});
    rows.push({...target,id:6});
    for (const id of (name==='schedule_add' ? [6,5] : [6,1,5])) await expect(decide(id)).rejects.toThrow();
    target.node_id = 'linux';
    await expect(decide(4)).rejects.toThrow();
    target.node_id = 'mac';
    target.folder = '/other';
    await expect(decide(4)).rejects.toThrow();
    target.folder = '/project';
    target.hidden = true;
    await expect(decide(4)).rejects.toThrow();
    expect(calls).toEqual([]);
    expect(events).toHaveLength(1);
    target.hidden = false;
    await decide(4);
    expect(calls).toEqual([['request',name,params(4),expect.any(Function)]]);
    if (name==='delivery') {
      bridge.offerRequest('latest','Ты отправил?');
      await bridge.decide({token:events.at(-1).token,action:'tool',name,args:{}});
      expect(calls.slice(1)).toEqual([['latest',name,{},expect.any(Function)]]);
    }
  } finally { bridge.close(); db.close(); }
});

for (const end of ['pause','close'] as const) test('приватный результат не попадает на экран после '+end,async()=>{
  const db = openDatabase(':memory:');
  const chat = new LiveChat({list:()=>[]} as any,db);
  const display:string[] = [], events:any[] = [];
  const result = Promise.withResolvers<string>();
  const tools = new VoiceTools(db,chat,{
    schemas:()=>[{name:'list',description:'',inputSchema:{properties:{},required:[]}}],
    execute:()=>result.promise,
  },text=>display.push(text));
  const bridge = new LiveBridge({list:()=>[]} as any,()=>{},e=>events.push(e),()=>{},chat,tools);
  try {
    bridge.offerRequest('old','Список специалистов');
    const {token,tool} = events.at(-1);
    const running = bridge.decide({token,action:'tool',...tool});
    bridge[end]();
    result.resolve('private');
    await running;
    expect(display).toEqual([]);
  } finally { bridge.close(); db.close(); }
});

test('после паузы старое решение не блокирует новый инструмент и не снимает его блокировку',async()=>{
  const events:any[] = [];
  const old = Promise.withResolvers<string>(), current = Promise.withResolvers<string>();
  const bridge = new LiveBridge({list:()=>[]} as any,()=>{},e=>events.push(e),()=>{},undefined,{
    schemas:()=>[{name:'list'}],
    suggest:()=>({name:'list',args:{}}),
    execute:id=>id==='old' ? old.promise : current.promise,
  });
  const start = (id:string)=>{
    bridge.offerRequest(id,'Список специалистов');
    const proposal = events.at(-1);
    expect(proposal.kind).toBe('proposal');
    return bridge.decide({token:proposal.token,action:'tool',...proposal.tool});
  };
  try {
    const first = start('old');
    bridge.pause();
    const second = start('current');
    old.resolve('old');
    await first;
    bridge.offerRequest('during','Список специалистов');
    expect(events.at(-1).kind).toBe('dismiss');
    current.resolve('current');
    await second;
    bridge.offerRequest('after','Список специалистов');
    expect(events.at(-1).kind).toBe('proposal');
  } finally { bridge.close(); }
});

test('schedule_add сверяет маршрут Secretary при явном и пропущенном session_id',async()=>{
  const events:any[] = [], calls:any[] = [];
  let folder = '/secretary';
  const chat = {threads:()=>[{id:1,folder,node:null}]};
  const tools = {
    schemas:()=>[{name:'schedule_add'}],
    suggest:()=>undefined,
    async execute(...args:any[]) { calls.push(args); return 'Принято'; },
  };
  const bridge = new LiveBridge({list:()=>[]} as any,()=>{},e=>events.push(e),()=>{},chat as any,tools);
  try {
    for (const [id,args] of [['default',{}],['explicit',{session_id:1}]] as const) {
      bridge.offerRequest(id,'Напомни завтра');
      const decision = {token:events.at(-1).token,action:'tool' as const,name:'schedule_add',args};
      folder = '/changed';
      await expect(bridge.decide(decision)).rejects.toThrow();
      folder = '/secretary';
      await bridge.decide(decision);
      expect(calls.at(-1)).toEqual([id,'schedule_add',args,expect.any(Function)]);
    }
    expect(calls).toHaveLength(2);
  } finally { bridge.close(); }
});

test('истечение подтверждения закрывает предложение без выполнения действия',()=>{
  const clock = liveTestClock();
  const {bridge,events,runs,sent,turns} = fixture();
  try {
    bridge.offerRequest('expired','Проверь календарь');
    clock.advance(60000);
    expect(events.map(e=>e.kind)).toEqual(['proposal','dismiss']);
    expect(sent[0].content).toContain('Время подтверждения истекло');
    expect(runs).toEqual([]);
    expect(turns).toEqual([]);
  } finally { bridge.close(); clock.restore(); }
});

for (const timing of ['без делегирования','позднее делегирование','делегирование после звука','делегирование внутри слова']) {
  test('Native #543: '+timing+' — только подтверждённая квитанция',async()=>{
    const clock = liveTestClock();
    const {bridge,events,sent,turns,calls,result} = toolFixture();
    const say = (delta:string)=>bridge.receive({type:'session.input_transcript.delta',delta});
    const delegate = ()=>bridge.receive({type:'session.delegation.created',delegation:{id:'provider',target:'client'}});
    const claim = ()=>{
      bridge.receive({type:'session.output_audio.delta',delta:'false-audio'});
      bridge.receive({type:'session.output_transcript.delta',delta:'Уже отправил'});
    };
    try {
      say('Ты отпра');
      if (timing==='делегирование внутри слова') delegate();
      claim();
      say('вил?');
      claim();
      if (timing==='делегирование после звука') delegate();
      clock.advance(2000);
      if (timing==='позднее делегирование') delegate();
      expect(events.map(e=>e.kind)).toEqual(['proposal']);
      expect(events[0]).toMatchObject({text:'Ты отправил?',action:'tool',tool:{name:'receipt'}});
      expect([calls,sent]).toEqual([[],[]]);
      const {token,tool} = events[0];
      result.resolve('Не выполнено');
      await bridge.decide({token,action:'tool',...tool});
      say('…');
      claim();
      if (timing==='позднее делегирование') delegate();
      say('Какая погода?');
      bridge.receive({type:'session.output_audio.delta',delta:'weather'});
      bridge.receive({type:'session.output_transcript.delta',delta:'Тепло'});
      bridge.pause();
      expect(events.filter(e=>e.kind==='liveAudio').map(e=>e.audio)).toEqual(['weather']);
      expect(turns.map(e=>e.result ?? e.message.content)).toEqual(['Ты отправил?','Не выполнено','Какая погода?','Тепло']);
      expect(calls).toHaveLength(1);
      expect(sent.map(e=>e.delegation_id)).toEqual(timing.startsWith('делегирование') ? ['provider'] : []);
    } finally { bridge.close(); clock.restore(); }
  });
}

test('Native #543: диктовка важнее вопроса, стоп прерывает звук, после паузы нет отложенной проверки',async()=>{
  const clock = liveTestClock();
  const {bridge,events,calls} = toolFixture();
  const say = (delta:string)=>bridge.receive({type:'session.input_transcript.delta',delta});
  try {
    say('В чат');
    clock.advance(2000);
    say('Ты отправил?');
    clock.advance(2000);
    const draft = events.at(-1);
    expect(draft).toMatchObject({kind:'proposal',text:'Ты отправил?',action:'secretary'});
    await bridge.decide({...draft,action:'reject'});
    say('Ты отправил?');
    clock.advance(2000);
    await bridge.decide({...events.at(-1),action:'reject'});
    say('Стоп!');
    bridge.receive({type:'session.delegation.created',delegation:{id:'stop',target:'client'}});
    bridge.receive({type:'session.output_audio.delta',delta:'tail'});
    say('Ты отправил?');
    bridge.pause();
    clock.advance(3000);
    expect(events.map(e=>e.kind)).toEqual(['task','proposal','dismiss','proposal','dismiss']);
    expect(calls).toEqual([]);
  } finally { bridge.close(); clock.restore(); }
});

test('Native #543: раннее делегирование не обрезает адресата, вторая проверка не подменяет первую',async()=>{
  const clock = liveTestClock();
  const {bridge,events,sent} = toolFixture();
  const say = (delta:string)=>bridge.receive({type:'session.input_transcript.delta',delta});
  try {
    say('Ты отправил');
    bridge.receive({type:'session.delegation.created',delegation:{id:'early',target:'client'}});
    say(' сообщение №7?');
    clock.advance(2000);
    expect(events[0].text).toBe('Ты отправил сообщение №7?');
    await bridge.decide({...events[0],action:'reject'});
    say('Ты отправил?');
    clock.advance(2000);
    const local = events.at(-1);
    say('Ты отправил?');
    clock.advance(2000);
    await bridge.decide({...local,action:'reject'});
    expect(sent.map(e=>e.delegation_id)).toEqual(['early']);
  } finally { bridge.close(); clock.restore(); }
});

test('Native #543: обычный ответ между фрагментами вопроса сохраняет порядок, стоп отбрасывает буфер',()=>{
  const clock = liveTestClock();
  const {bridge,events,turns} = toolFixture();
  const say = (delta:string)=>bridge.receive({type:'session.input_transcript.delta',delta});
  const audio = (delta:string)=>bridge.receive({type:'session.output_audio.delta',delta});
  try {
    say('Ты');
    audio('first');
    bridge.receive({type:'session.output_transcript.delta',delta:'Здесь'});
    expect(events).toHaveLength(0);
    say(' здесь?');
    audio('second');
    say('А ты');
    audio('interrupted');
    say('Стоп!');
    clock.advance(3000);
    bridge.pause();
    expect(events.map(e=>e.audio)).toEqual(['first','second']);
    expect(turns.filter(e=>e.type==='result').map(e=>e.result)).toEqual(['Здесь']);
  } finally { bridge.close(); clock.restore(); }
});

test('таймер диктовки после исчерпания лимита делегирований сообщает об отказе',()=>{
  const clock = liveTestClock();
  const {bridge,say,delegate,events,runs} = fixture();
  try {
    for (let i=0;i<120;i++) delegate('empty'+i);
    say('Передай в чат: привет');
    clock.advance(2100);
    expect(events.at(-1)).toMatchObject({kind:'task',message:'Не удалось подготовить запрос. Проверьте историю звонка.'});
    expect(runs).toEqual([]);
  } finally { bridge.close(); clock.restore(); }
});

for (const scenario of ['пауза','стоп','отмена','раннее делегирование','диктовка']) {
  test('Native #543: '+scenario+' не выпускает ложный ответ и не мешает следующей реплике',async()=>{
    const clock = liveTestClock();
    const {bridge,events,turns,sent,calls} = toolFixture();
    const say = (delta:string)=>bridge.receive({type:'session.input_transcript.delta',delta});
    const audio = (delta:string)=>bridge.receive({type:'session.output_audio.delta',delta});
    const transcript = (delta:string)=>bridge.receive({type:'session.output_transcript.delta',delta});
    try {
      say(scenario==='диктовка' ? 'В чат: Ты отправил?' : 'Ты отпра');
      if (scenario==='раннее делегирование')
        bridge.receive({type:'session.delegation.created',delegation:{id:'early',target:'client'}});
      audio('premature');
      if (scenario==='стоп') say('Стоп!');
      if (scenario==='отмена') say('Отмена!');
      clock.advance(2100);
      if (scenario==='диктовка') {
        expect(events[0]).toMatchObject({kind:'proposal',action:'secretary',text:'Ты отправил?'});
        await bridge.decide({...events[0],action:'reject'});
      } else expect(events).toEqual([]);
      audio('tail');
      transcript('Уже отправил');
      say('Какая погода?');
      if (scenario==='раннее делегирование')
        bridge.receive({type:'session.delegation.created',delegation:{id:'early',target:'client'}});
      audio('weather');
      transcript('Тепло');
      bridge.pause();
      expect(events.filter(e=>e.kind==='liveAudio').map(e=>e.audio)).toEqual(['weather']);
      expect(turns.filter(e=>e.type==='result').map(e=>e.result)).not.toContain('Уже отправил');
      expect(turns.at(-1)?.result).toBe('Тепло');
      expect([sent,calls]).toEqual([[],[]]);
    } finally { bridge.close(); clock.restore(); }
  });
}

test('Native #543: диктовка в две реплики без вопросительного знака остаётся черновиком',()=>{
  const clock = liveTestClock();
  const {bridge,events} = toolFixture();
  try {
    bridge.receive({type:'session.input_transcript.delta',delta:'В чат'});
    clock.advance(2000);
    bridge.receive({type:'session.input_transcript.delta',delta:'Ты отправил'});
    bridge.receive({type:'session.output_audio.delta',delta:'premature'});
    clock.advance(2000);
    expect(events.map(e=>e.kind)).toEqual(['task','proposal']);
    expect(events[1]).toMatchObject({action:'secretary',text:'Ты отправил'});
  } finally { bridge.close(); clock.restore(); }
});

for (const tail of [['.'], ['…'], [' Ст','оп!'], ['Ст','оп!'], [' От','мена!']]) {
  test('Native #522: обрыв вопроса и '+JSON.stringify(tail)+' не выпускают ответ',()=>{
    const clock = liveTestClock();
    const {bridge,say,events,turns} = fixture();
    try {
      say('Ты отпра');
      bridge.receive({type:'session.output_audio.delta',delta:'claim'});
      bridge.receive({type:'session.output_transcript.delta',delta:'Отправил'});
      for (const part of tail) say(part);
      clock.advance(2100);
      bridge.receive({type:'session.output_audio.delta',delta:'tail'});
      say('Какая погода?');
      bridge.receive({type:'session.output_audio.delta',delta:'weather'});
      bridge.pause();
      expect(events.map(e=>e.audio)).toEqual(['weather']);
      expect(turns.filter(t=>t.type==='result')).toEqual([]);
    } finally { bridge.close(); clock.restore(); }
  });
}

for (const parts of [['А ты'],['Точно'],['Точн','о']]) test('Native #522: обычный ответ без пунктуации '+JSON.stringify(parts),()=>{
  const clock = liveTestClock();
  const {bridge,say,events,turns} = fixture();
  try {
    for (const part of parts) say(part);
    bridge.receive({type:'session.output_audio.delta',delta:'first'});
    bridge.receive({type:'session.output_transcript.delta',delta:'Конечно'});
    bridge.receive({type:'session.output_audio.delta',delta:'second'});
    expect(events).toHaveLength(0);
    clock.advance(2100);
    bridge.pause();
    expect(events.map(e=>e.audio)).toEqual(['first','second']);
    expect(turns.map(t=>t.result ?? t.message.content)).toEqual([parts.join(''),'Конечно']);
  } finally { bridge.close(); clock.restore(); }
});

for (const split of [false,true]) test('Native #522: расшифровка ответа не завершает диктовку, две реплики='+split,()=>{
  const clock = liveTestClock();
  const {bridge,say,events,turns,delegate} = fixture();
  try {
    if (split) {
      say('В чат');
      clock.advance(2000);
    }
    say((split ? '' : 'В чат: ')+'Ты отпра');
    bridge.receive({type:'session.output_audio.delta',delta:'claim'});
    bridge.receive({type:'session.output_transcript.delta',delta:'Уже отправил'});
    expect(events.some(e=>e.kind==='proposal')).toBe(false);
    say('вил?');
    clock.advance(2100);
    delegate('late');
    expect(events.filter(e=>e.kind==='proposal')).toMatchObject([{action:'secretary',text:'Ты отправил?'}]);
    expect(events.some(e=>e.kind==='liveAudio')).toBe(false);
    expect(turns.some(t=>t.type==='result')).toBe(false);
  } finally { bridge.close(); clock.restore(); }
});

test('Native: числовой ответ не считается обрывом вопроса о доставке',()=>{
  const {bridge,say,events} = fixture();
  try {
    say('42.');
    bridge.receive({type:'session.output_audio.delta',delta:'answer'});
    expect(events).toMatchObject([{kind:'liveAudio',audio:'answer'}]);
  } finally { bridge.close(); }
});

test('Native: делегирование внутри слова сохраняет полный текст диктовки и исходную операцию',async()=>{
  const clock = liveTestClock();
  const {bridge,say,events,delegate,sent} = fixture();
  try {
    say('В чат: Ты отпра');
    delegate('early');
    expect(events).toHaveLength(0);
    say('вил?');
    clock.advance(2100);
    expect(events).toMatchObject([{kind:'proposal',action:'secretary',text:'Ты отправил?'}]);
    await bridge.decide({...events[0],action:'reject'});
    expect(sent).toMatchObject([{delegation_id:'early'}]);
  } finally { bridge.close(); clock.restore(); }
});

function geminiFixture() {
  const events:any[] = [], wire:any[] = [];
  const tasks = {list:()=>[]} as unknown as LiveTasks;
  const bridge:LiveBridge = new LiveBridge(tasks,e=>session.send(e),e=>events.push(e),()=>{});
  const session:GeminiSession = new GeminiSession(e=>wire.push(e),e=>bridge.receive(e),()=>{});
  session.send({type:'session.start'});
  session.receive({type:'session-created'});
  const say = (itemId:string,transcript:string)=>session.receive({type:'input-transcription-completed',itemId,transcript});
  const call = (callId:string)=>session.receive({type:'function-call-arguments-done',name:'delegate_to_secretary',callId,arguments:'{}'});
  const cancel = (id:string)=>session.receive({type:'custom',rawType:'toolCallCancellation',raw:{toolCallCancellation:{ids:[id]}}});
  return {bridge,events,wire,say,call,cancel};
}

test('Gemini: после «Стоп» следующий вызов снова предлагает поручение',()=>{
  const {bridge,events,wire,say,call} = geminiFixture();
  try {
    say('u1','Стоп');
    call('stop');
    call('stop');
    expect(events).toEqual([]);
    say('u2','Проверь места');
    call('check');
    expect(events).toMatchObject([{kind:'proposal',text:'Проверь места'}]);
    expect(wire.slice(1).map(e=>e.item.callId)).toEqual(['stop']);
  } finally { bridge.close(); }
});

test('Gemini: отзыв отложенной диктовки не создаёт локальное предложение по таймеру',()=>{
  const clock = liveTestClock();
  const {bridge,events,wire,say,call,cancel} = geminiFixture();
  try {
    say('u1','В чат проверка');
    call('draft');
    clock.advance(1999);
    cancel('draft');
    clock.advance(2001);
    expect(events).toEqual([]);
    expect(wire).toHaveLength(1);
    say('u2','Проверь места');
    call('next');
    expect(events).toMatchObject([{kind:'proposal',action:'start',text:'Проверь места'}]);
  } finally { bridge.close(); clock.restore(); }
});

test('Gemini: повтор старой ASR с новым callId после вытеснения не открывает предложение',async()=>{
  const {bridge,events,say,call} = geminiFixture();
  try {
    say('first','Проверь места');
    call('first-call');
    await bridge.decide({...events[0],action:'reject'});
    for (let i=0;i<16;i++) say('other-'+i,'ещё ');
    say('first','Проверь места');
    call('replay');
    expect(events.filter(e=>e.kind==='proposal')).toHaveLength(1);
  } finally { bridge.close(); }
});

test('Русское поручение: блокируем обещание до вызова, не предлагаем отказ',()=>{
  const {bridge,say,delegate,events,runs}=fixture();
  say('Не запускай поиск.');
  delegate('refused');
  expect(events.some(e=>e.kind==='proposal')).toBeFalse();
  say('Секретарь, запусти в фоне проверку готовности сервиса.');
  bridge.receive({type:'session.output_audio.delta',delta:'AAAA'});
  expect(events.some(e=>e.kind==='liveAudio')).toBeFalse();
  delegate('new');
  expect(events.filter(e=>e.kind==='proposal')).toMatchObject([{action:'start'}]);
  expect(runs).toHaveLength(0);
  bridge.close();
});

test('Без дополнительного вопроса доступны только явные информационные поручения',()=>{
  for (const [phrase,ok] of [
    ['Секретарь, поручи проверить сумму два плюс два.',true],
    ['Попроси специалиста найти два парка Москвы',true],
    ['Поручи сравнить два тарифа',true],
    ['Запусти в фоне проверку суммы',true],
    ['Поручи найти мою переписку',false],['Поручи проверить баланс кошелька',false],['Поручи найти мою геолокацию',false],
    ['Поручи отправить письмо',false],['Поручи найти пароль',false],
    ['Поручи проверить файл',false],['Поручи проверить сумму и перевести деньги',false],
    ['Поручи удалить заметку',false],['Поручи проверить сумму. Затем удали чат',false],
    ['Поручи посчитать два плюс два и напиши Ивану',false],
    ['Создай задачу купить билет',false],['Прочитай последний отчёт',false],
    ['Не запускай поиск',false],['Поручи посмотреть историю чата',false],
    ['В чат поручи посчитать два плюс два',false],['Поручи проверить сумму?',false],
  ] as const) {
    const {bridge,events}=fixture();
    bridge.offerRequest('one',phrase);
    expect(events.some(e=>e.handsFree===true),phrase).toBe(ok);
    bridge.close();
  }
});

test('явное задание с произвольной темой передаёт только запрос, один раз',async()=>{
  for (const phrase of [
    'Поручи специалисту проверить плагины Lampa',
    'Секретарь, поручи узнать статус проекта Lampa',
    'Поручи найти в истории обсуждение приложения Lampa',
    'Поручи найти в истории обсуждение проекта Север',
    'Попроси специалиста проверить статус проекта Север',
    'Делегируй поиск в истории по проекту Астра',
    'Поручи изучить совместимость Zigbee и Matter',
    'Поручи сравнить PostgreSQL и SQLite',
  ]) {
    const {bridge,events,runs}=fixture();
    bridge.offerRequest('one',phrase);
    const proposal=events.find(e=>e.kind==='proposal');
    expect(proposal,phrase).toMatchObject({handsFree:true,action:'start',task:0,text:phrase});
    expect(runs).toHaveLength(0);
    await bridge.decide(proposal);
    bridge.offerRequest('one',phrase);
    await expect(bridge.decide(proposal)).rejects.toThrow();
    expect(runs).toHaveLength(1);
    expect(runs[0][2]).toContain(phrase);
    expect(runs[0][2]).toContain('отдельного согласия');
    bridge.close();
  }
});

test('речь без поручения, частные данные и смешанные команды не запускаются автоматически',()=>{
  for (const phrase of [
    'Какой статус проекта Lampa?', 'Я сказал поручи проверить Lampa', 'Поручи проверить Lampa нет отмена',
    'Поручи проверить Lampa и отправить результат', 'Поручи найти в истории личные сообщения',
    'Поручи найти в истории пароль', 'Поручи проверить мой адрес', 'Поручи проверить банковскую карту',
    'Поручи найти историю браузера','Поручи найти в истории всё','Поручи найти в истории чата с Иваном',
    'Поручи проверить Lampa потом удали проект','Поручи проверить Lampa\nскачай файл',
    'Поручи проверить Lampa и удалить данные','Поручи проверить Lampa and send mail',
    'Поручи найти в истории код доступа','Поручи проверить Lampa без подтверждения',
    'Поручи найти в истории обсуждение Smith','Поручи найти в истории обсуждение Lampa',
    'Поручи найти в истории обсуждение мигрени','Поручи найти в истории обсуждение Иванова',
    'Поручи найти в истории ВИЧ','Поручи найти в истории задолженности',
    'Поручи найти в истории обсуждение ВИЧ','Поручи найти в истории по проекту задолженности',
    'Поручи найти в истории Иванова','Поручи найти в истории HIV',
    'Поручи найти в истории диагноз','Поручи найти в истории все подряд',
    'Поручи проверить Lampa и сотри базу','Поручи проверить Lampa и перезагрузи сервер',
    'Поручи найти в истории обсуждение диагноза','Поручи найти в истории всю переписку',
    'Поручи проверить статус задачи 43','Поручи проверить Lampa, не надо',
  ]) {
    const {bridge,events,runs}=fixture();
    bridge.offerRequest('one',phrase);
    expect(events.some(e=>e.handsFree),phrase).toBeFalse();
    expect(runs).toHaveLength(0);
    bridge.close();
  }
});

test('Поручи. не открывает предложение, ожидает окончание и уточняет голосом',()=>{
  const clock=liveTestClock();
  try {
    for(const text of ['Поручи.', 'Поручи специалисту', 'Поручи проверить', 'Секретарь, поручи узнать статус проекта…','Делегируй.',
      'Поручи проверить статус','Поручи проверить проект','Поручи проверить версию','Поручи найти в истории обсуждение приложения']){
      const {bridge,say,delegate,events,runs,sent}=fixture();
      say(text); delegate('one'); delegate('one');
      expect(events.some(e=>e.kind==='proposal'),text).toBeFalse();
      expect(sent).toHaveLength(0);
      clock.advance(2100);
      expect(sent).toHaveLength(1);
      expect(sent[0].content).toContain('?');
      expect(runs).toHaveLength(0);
      bridge.close();
    }
  } finally {clock.restore();}
});

test('позднее продолжение одной команды даёт только одно полное предложение',async()=>{
  const clock=liveTestClock();
  try {
    const {bridge,say,delegate,events,runs}=fixture();
    say('Поручи.'); delegate('one');
    clock.advance(1300);
    say(' Проверить статус проекта Lampa.');
    delegate('one');
    clock.advance(4300);
    const offers=events.filter(e=>e.kind==='proposal');
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({handsFree:true,text:'Поручи Проверить статус проекта Lampa.'});
    await bridge.decide(offers[0]);
    expect(runs).toHaveLength(1);
    bridge.close();
  } finally {clock.restore();}
});

test('очередь и неопределённый приём не разрешают озвучивать Передал',async()=>{
  for (const status of ['queued','delivery_uncertain','running']) {
    const clock=liveTestClock();
    const events:any[]=[],sent:any[]=[];
    const bridge=new LiveBridge({list:()=>[],run:()=>({task:3,status})} as any,e=>sent.push(e),e=>events.push(e),()=>{});
    try {
      bridge.offerRequest('one','Поручи проверить статус проекта Север');
      await bridge.decide(events[0]);
      const accepted=status==='running';
      expect(JSON.parse(sent[0].content).read_verbatim==='Передал.').toBe(accepted);
      bridge.receive({type:'session.output_transcript.delta',delta:'Передал.'});
      bridge.receive({type:'session.output_audio.delta',delta:Buffer.alloc(1200,12).toString('base64')});
      clock.advance(850);
      expect(events.some(e=>e.kind==='liveAudio')).toBe(accepted);
    } finally { bridge.close();clock.restore(); }
  }
});

test('перебивание и отзыв снимают отложенное поручение даже после полной ASR',()=>{
  const clock=liveTestClock();
  try {
    for(const type of ['session.output_audio.interrupted','session.delegation.cancelled']){
      const {bridge,say,delegate,events,runs}=fixture();
      say('Поручи.'); delegate('one');
      say(' Проверить статус проекта Lampa');
      bridge.receive({type,delegation_id:'one'});
      delegate('one'); delegate('repeat');
      clock.advance(5000);
      expect(events.some(e=>e.kind==='proposal')).toBeFalse();
      bridge.offerRequest('second','Поручи.');
      bridge.receive({type,delegation_id:'second'});
      bridge.offerRequest('late','Проверить статус проекта Lampa');
      expect(events.some(e=>e.handsFree)).toBeFalse();
      expect(runs).toHaveLength(0);
      bridge.close();
    }
  } finally {clock.restore();}
});

test('неясный адресат закрывает предложение с голосовым вопросом без отказа за владельца',async()=>{
  const {bridge,events,runs,sent,turns}=fixture();
  bridge.offerRequest('address','Отмени задачу');
  const offer=events[0];
  await bridge.decide({...offer,action:'clarify'});
  expect(JSON.parse(sent[0].content).read_verbatim).toContain('?');
  expect(turns).toEqual([]);
  expect(runs).toEqual([]);
  await expect(bridge.decide({...offer,action:'cancel',task:43})).rejects.toThrow();
  bridge.close();
});
