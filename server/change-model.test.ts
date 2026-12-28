import { expect, test } from 'bun:test';
import { openDatabase } from './database';
import { serveMcp } from './mcp';
import { Sessions } from './sessions';
import { chatTranscript } from './chat';
import type { Turn, TurnOptions } from './harness';

const models = async (h:string) => [{id:h==='codex'?'astra':'pag/flash', supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'max'}]}];
const req = (id:number, settings:object={harness:'codex',model:'astra',reasoning:'low'}) => ({id,clientMessageId:crypto.randomUUID(),...settings});
const flush = () => Bun.sleep(5);

function fixture(db=openDatabase(':memory:'), listModels=models) {
  const calls:{h:string,text:string,o:TurnOptions,end:()=>void}[]=[];
  const run = (h:string):Turn => (o,text)=>new Promise(resolve=>calls.push({h,text,o,end:()=>resolve(true)}));
  const sessions=new Sessions(db,{turns:{opencode:run('opencode'),codex:run('codex')},onEvent(){},onChange(){},checkModel:async()=>{}});
  sessions.load('/tmp/control');
  const server=serveMcp(sessions,{port:0,listModels,root:'/tmp/control'});
  async function call(id:number,args:object,name='change_model',token=sessions.get(id).context.mcpToken) {
    const response=await fetch(new URL('/mcp/'+id,server.url),{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
    if (!response.ok) throw Error(String(response.status));
    const {result}=await response.json();
    if(result.isError)throw Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  const create=(parentId=1)=>sessions.create({folder:'/tmp/task',parentId,harness:'opencode',model:'pag/flash',reasoning:'max'});
  return {calls,db,sessions,call,create,[Symbol.dispose](){server.stop(true)}};
}

test('change_model: OpenCode → Codex после хода, FIFO, повтор UUID и отказ без подмены',async()=>{
  using f=fixture();
  const boss=await f.create(), w=await f.create(boss.id), old=w.info;
  w.send('исходное поручение');
  const a=f.calls[0];
  a.o.onSessionId('previous');a.o.onDispatching();a.o.onAccepted();
  const args=req(w.id);
  const change=await f.call(boss.id,args);
  expect(change.current.harness).toBe('opencode');
  expect(change.next.harness).toBe('codex');
  expect(await f.call(boss.id,args)).toEqual(change);
  await expect(f.call(boss.id,req(w.id,{reasoning:'low'}))).rejects.toThrow();
  w.sendDelegated('свежая задача','follow_up',crypto.randomUUID());
  expect(a.o.interrupt.aborted).toBe(false);
  expect(f.calls).toHaveLength(1);
  a.o.onEvent({type:'result',result:'свежий ответ'});a.end();await flush();
  const own=f.calls.filter(c=>c.o.mcpRole==='worker');expect(own).toHaveLength(2);
  const b=own[1];
  expect(b.h).toBe('codex');
  expect(b.o).toMatchObject({model:'astra',reasoning:'low',resumeId:null});
  expect(b.text).toContain('исходное поручение');expect(b.text).toContain('свежий ответ');
  expect(b.text.endsWith('свежая задача')).toBe(true);
  expect(w.info).toMatchObject({id:old.id,parent_id:old.parent_id,folder:old.folder,branch:old.branch});
  b.o.onSessionId('new');b.o.onDispatching();b.o.onAccepted();b.end();await flush();
  await f.call(boss.id,req(w.id,{reasoning:'max'}));
  expect(w.info).toMatchObject({model:'astra',reasoning:'max',harness_session_id:'new'});
  expect((await f.call(boss.id,args)).current.reasoning).toBe('max');
  expect(w.events().filter(e=>e.type==='model_switch')).toHaveLength(2);
  await expect(f.call(boss.id,req(w.id,{model:'missing'}))).rejects.toThrow();
  await expect(f.call(boss.id,req(w.id,{reasoning:'invalid'}))).rejects.toThrow();
  await expect(f.call(1,req(w.id))).rejects.toThrow();
  await expect(f.call(boss.id,req(boss.id))).rejects.toThrow();
  expect(w.info.model).toBe('astra');
});

test('change_model: сохранение при обрыве, после рестарта повтор не создаёт ход',async()=>{
  using f=fixture();
  const w=await f.create();
  w.send('первая'); f.calls[0].o.onDispatching();f.calls[0].o.onAccepted();
  w.send('вторая');
  const args=req(w.id);await f.call(1,args);
  using restored=fixture(f.db);
  const target=restored.sessions.get(w.id);
  expect(target.info.harness).toBe('codex');
  expect((await restored.call(1,args)).next).toBeNull();
  expect(restored.calls).toHaveLength(0);
  expect(target.queue.list().map(m=>m.text)).toEqual(['вторая']);
  expect(target.events().filter(e=>e.type==='model_switch')).toHaveLength(1);
});

test('change_model: Worker видит только свои сообщения после границы памяти и только во время хода',async()=>{
  using f=fixture();
  const boss=await f.create(),child=await f.create(boss.id);
  boss.send('чужая канарейка');f.calls[0].o.onDispatching();f.calls[0].o.onAccepted();
  child.send('старая канарейка');f.calls[1].o.onDispatching();f.calls[1].o.onAccepted();
  f.db.run("INSERT OR REPLACE INTO fact_bindings(session_id,scope,after_event) SELECT ?, 'private', max(rowid) FROM events",[child.id]);
  child.emit({type:'result',result:'промежуточная канарейка'});
  child.emit({type:'context_reset'});
  child.emit({type:'result',result:'новая канарейка'});
  const token=child.context.mcpToken;
  const found=await f.call(child.id,{query:'канарейка'},'recall');
  expect(found.map((r:any)=>r.text)).toEqual(['новая канарейка']);
  await expect(f.call(child.id,{},'list')).rejects.toThrow();
  await expect(f.call(child.id,req(boss.id))).rejects.toThrow();
  f.calls[1].end();await flush();
  await expect(f.call(child.id,{query:'канарейка'},'recall',token)).rejects.toThrow('401');
});

test('change_model: большой контекст оставляет начало поручения и свежий хвост после сброса',async()=>{
  using f=fixture();const s=await f.create();
  const user=(text:string)=>s.emit({type:'user',plainMessage:true,message:{content:text}});
  user('забыто');s.emit({type:'context_reset'});user('продолжай проект');
  s.emit({type:'result',result:'x'.repeat(110000)+'свежий хвост'});
  const history=chatTranscript(f.db,s.id);
  expect(history.length).toBeLessThanOrEqual(100000);
  for(const word of ['продолжай проект','свежий хвост','recall','git status'])expect(history).toContain(word);
  expect(history).not.toContain('забыто');
});

test('change_model: пока каталог отвечает, параллельный запрос не обгоняет первый, отзыв доступа останавливает смену',async()=>{
  const ready=Promise.withResolvers<void>(), finish=Promise.withResolvers<void>();
  using f=fixture(undefined,async h=>{ready.resolve();await finish.promise;return models(h)});
  const s=await f.create();
  const first=f.call(1,req(s.id));
  await ready.promise;
  await expect(f.call(1,req(s.id))).rejects.toThrow('проверяется');
  s.setHidden(true); finish.resolve();
  await expect(first).rejects.toThrow();
  expect(s.info.harness).toBe('opencode');
  expect(s.nextModel).toBeNull();
});

import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexTurn } from './codex';
import { opencodeTurn } from './opencode';

for(const refuse of [true,false])test('change_model: реальные адаптеры с подставными CLI, несовпадение модели '+refuse,async()=>{
  const root=mkdtempSync(join(tmpdir(),refuse?'refuse-model-':'switch-'));
  const path=process.env.PATH;
  const db=openDatabase(':memory:');
  const sessions=new Sessions(db,{turns:{opencode:(o,t,i)=>o.secretary?Promise.resolve(false):opencodeTurn(o,t,i),codex:(o,t,i)=>o.secretary?Promise.resolve(false):codexTurn(o,t,i)},checkModel:async()=>{},onEvent(){},onChange(){}});
  try {
    for(const name of ['codex','opencode'])writeFileSync(join(root,name),'#!/bin/sh\nexec "'+process.execPath+'" "'+join(import.meta.dir,'test-fixtures','fake-'+name+'.ts')+'"\n',{mode:0o755});
    process.env.PATH=root+':'+path;
    sessions.load(root);
    const w=await sessions.create({folder:root,parentId:1,harness:'opencode',model:'pag/beam-free',reasoning:'max'});
    const wait=async()=>{
      const until=Date.now()+5000;
      while(w.busy && Date.now()<until) await Bun.sleep(10);
      expect(w.busy).toBe(false);
    };
    w.send('original task');await wait();
    expect(w.observedModel).toEqual({model:'pag/beam-free',reasoning:'max'});
    await sessions.changeModel(1,req(w.id),()=>w,models);
    w.send('continue');await wait();
    const log=join(root,'calls.log');
    const entries=existsSync(log)?readFileSync(log,'utf8').trim().split('\n').map(l=>JSON.parse(l)).filter(e=>e.text):[];
    expect(entries).toHaveLength(refuse?1:2);
    if(refuse){
      expect(w.info.harness).toBe('codex');
      expect(w.queue.list().map(m=>m.text)).toEqual(['continue']);
      expect(w.observedModel).toBeUndefined();
    }else{
      expect(w.observedModel?.model).toBe('astra');
      expect(entries[1].text).toContain('original task');
      expect(entries[1].text.endsWith('continue')).toBe(true);
      expect(w.queue.list()).toHaveLength(0);
    }
    sessions.stop(w.id);
  }finally{process.env.PATH=path;rmSync(root,{recursive:true,force:true});}
});
