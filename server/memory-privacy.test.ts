import {MemoryEvents} from './memory-events';
import {chatPage} from './chat';
import {test,expect} from 'bun:test';
import {openDatabase} from './database';
import {Sessions} from './sessions';
import type {Turn} from './harness';

for (const suffix of ['', '.', '…', ' !']) test('forget fences owner hint '+JSON.stringify(suffix),async()=>{
  const db=openDatabase(':memory:');
  const hints:(string|undefined)[]=[];
  const run:Turn=async(o,text)=>{
    hints.push(sessions.get(1).procedureHint);
    o.onDispatching(); o.onAccepted(); o.onSessionId('synthetic');
    o.onEvent({method:'item/completed',params:{item:{type:'agentMessage',phase:'final_answer',text:'Ответ'}}});
    o.onEvent({method:'turn/completed',params:{turn:{status:'completed'}}});
    return true;
  };
  run.ownerProcedures=true;
  const sessions=new Sessions(db,{turns:{codex:run},onChange(){},onEvent(){},checkModel:async()=>{}});
  sessions.load(process.env.HOME!);
  const a=sessions.facts;
  const target={id:1,scope:a.view(1).scope};
  const decide=(action:string)=>a.procedure({...target,kind:'подготовь письмо',action,version:0,revision:a.view(1).evolution!.revision});
  async function send(text:string){
    const s=sessions.get(1);
    s.send(text, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: true });
    for(let i=0;i<100&&s.busy;i++)await Bun.sleep(1);
    expect(s.busy).toBe(false);
  }
  try {
    decide('enable');
    await send('Подготовь письмо о дате');
    await send('Сохрани как навык: Сначала проверь отчёт');
    decide('approve');
    await send('Подготовь письмо о плане');
    expect(hints.at(-1)).toContain('Сначала проверь отчёт');
    a.save({...target,key:'Тема',value:'Сначала проверь отчет'+suffix,version:0},undefined!);
    a.forget({...target,key:'Тема',version:a.view(1).facts[0].version});
    expect(a.search(1,'отчёт')).toEqual([]);
    await send('Подготовь письмо о встрече');
    expect(hints.at(-1)).toBeUndefined();
    expect(()=>a.procedure({...target,kind:'подготовь письмо',action:'restore',version:1,
      revision:a.view(1).evolution!.revision})).toThrow();
  } finally {db.close()}
});

for(const frame of [false,true]) test('private error frame='+frame,async()=>{
  const db=openDatabase(':memory:');
  const marker='QA_BLUEBIRD';
  let injected=false;
  const run:Turn=async(o,text)=>{
    injected=text.includes(marker);
    o.onDispatching();o.onAccepted();
    if(frame) o.onEvent({type:'result',is_error:true,result:'Invalid input '+marker});
    else throw Error('Invalid input '+marker);
    return false;
  };
  const sessions=new Sessions(db,{turns:{claude:run},onChange(){},onEvent(){},checkModel:async()=>{}});
  sessions.load(process.env.HOME!);
  const a=sessions.facts;
  try {
    a.save({id:1,scope:a.view(1).scope,key:'отчёт',value:marker,version:0},undefined!);
    const s=sessions.get(1);
    s.send('Какой отчёт?');
    for(let i=0;i<100&&s.busy;i++)await Bun.sleep(1);
    expect(s.busy).toBe(false);
    expect(injected).toBe(true);
    expect(JSON.stringify(chatPage(db,1))).not.toContain(marker);
    expect(JSON.stringify(s.events())).not.toContain(marker);
  } finally {db.close()}
});

test('ошибки и сообщения повторов не сохраняют фрагменты поиска памяти', () => {
  const events=new MemoryEvents();
  const marker='PRIVATE "VALUE"';
  events.retrieved([{value:marker}]);
  for (const event of [
    {type:'result',is_error:true,result:'PRIVATE'},
    {method:'error',params:{error:{message:marker}}},
    {method:'turn/completed',params:{turn:{status:'failed',error:{message:marker}}}},
    {type:'error',message:JSON.stringify({error:marker})},
    {params:{update:{_meta:{'opencode/retry':{message:marker}}}}},
  ]) {
    const filtered=events.filter(event);
    expect(filtered).toBeDefined();
    expect(JSON.stringify(filtered)).not.toContain('PRIVATE');
  }
});
