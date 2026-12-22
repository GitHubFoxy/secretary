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
  let result = 'token=synthetic';
  const tasks = {
    list:()=>[{id:43,name:'Задача'}],
    run:()=>({task:43,status:'completed',progress:'internal',error:'private',result}),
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
  bridge.receive({type:'session.input_transcript.delta',delta:'В чат: проверь версию'});
  bridge.receive({type:'session.delegation.created',delegation:{id:'req',target:'client'}});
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
  expect(turns.some(e=>e.liveTranscript)).toBe(false);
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
