import {test, expect} from 'bun:test';
import {openDatabase} from './database';
import {WorkoutDialogue,unavailable} from './workout';
import {VoiceCalls} from './calls';
import {Realtime} from './realtime';
import {realtimeCall} from '../web/src/realtime-call.js';
import {realtimeTransport} from '../web/src/realtime-transport.js';

const question='Какая у меня завтра тренировка?';
const source='Откуда ты это знаешь?';
const correction='Нет, какая у меня завтра тренировка?';
const plan='Завтра по плану — плавание.';
const explanation='Я посмотрел план тренировок на неделю. Разовые изменения там могут быть не указаны.';

for(const mode of ['Native','Cascade']) test(mode+': вопрос, источник и поправка через голосовой клиент',async()=>{
  const db=openDatabase(':memory:'), calls=new VoiceCalls(db,()=>{});
  const call={id:1,callId:crypto.randomUUID(),ready:Promise.resolve(true)};
  let transcript='',lookups=0,played=0,generated=0;
  const spoken:string[]=[],nodes:any[]=[],errors:any[]=[],events:any[]=[];
  const ws:any={readyState:1,bufferedAmount:0,close(){},send(data:string){
    if(JSON.parse(data).type==='response.create') generated++;
  }};
  const cloud:any={catalog:()=>({llm:[{id:'voice-pag/sample'}],asr:[{id:'mic'}],tts:[{id:'out',voices:['marin']}]}),
    openAsr:()=>({ready:Promise.resolve(),audio(){},stop(){},finish:async()=>transcript}),
    generateCloud:async()=>{generated++;throw Error('unexpected generation')}};
  const rt=new Realtime(calls,()=>{},{SECRETARY_REALTIME_MODEL:'gpt-realtime',SECRETARY_REALTIME_ENDPOINT:'wss://gateway.invalid/v1/realtime',SECRETARY_REALTIME_KEY:'test'},
    ()=>ws,{list:()=>[]} as any,undefined,cloud,undefined,undefined,async text=>{
      spoken.push(text);return Buffer.alloc(26000,8);
    },()=>{lookups++;return plan;});
  const owner=(e:any)=>{events.push(e);transport.event(e);};
  const receive=(type:string,extra={})=>ws.onmessage({data:JSON.stringify({type,...extra})});
  const transport=realtimeTransport(async (cmd:any)=>{
    if(cmd.type==='realtimeStart'){
      const ready=rt.start(cmd,owner);
      if(mode==='Native'){ws.onopen();receive('session.updated');}
      return ready;
    }
    const s=rt.stream(cmd,owner);
    if(cmd.type==='realtimeAudio') s.audio(cmd.audio,cmd.turnId);
    if(cmd.type==='realtimeCommit'){
      s.commit(cmd.turnId);
      if(mode==='Native'){
        receive('input_audio_buffer.committed',{item_id:cmd.turnId});
        for(let i=0;i<2;i++) receive('conversation.item.input_audio_transcription.completed',{item_id:cmd.turnId,transcript});
      }
    }
    if(cmd.type==='realtimePlayed'){played++;s.played(cmd.turnId);}
    if(cmd.type==='realtimeStop')s.close();
  },()=>call);
  const context={currentTime:0,createBuffer(_:number,n:number,rate:number){
    return {duration:n/rate,getChannelData:()=>new Float32Array(n)};
  },createBufferSource(){const node={connect(){},start(){},stop(){}};nodes.push(node);return node;}};
  const client=realtimeCall(transport,context,()=>{},(e:any)=>errors.push(e));
  try {
    calls.start(call,owner);
    await client.start(mode==='Native'?'gpt-realtime':{mode:'cascade',asr:'mic',tts:'out',llm:'voice-pag/sample'},'marin');
    for(const text of [question,source,correction]){
      transcript=text;
      const speech=Float32Array.from({length:600},(_,i)=>0.12*Math.sin(i/15));
      for(let i=0;i<13;i++)client.frame(speech);
      for(let i=0;i<32;i++)client.frame(new Float32Array(600));
      // Keep the accelerated test within the three-second audio burst limit.
      await Bun.sleep(mode==='Native' ? 270 : 0);
      expect(generated).toBe(0);
      expect(nodes.length).toBe(2);
      context.currentTime+=1;
      for(const node of nodes.splice(0))node.onended();
      context.currentTime+=1;
    }
    expect(JSON.stringify(events)).not.toContain(plan);
    expect(spoken).toEqual([plan,explanation,plan]);
    expect(lookups).toBe(2);
    expect(played).toBe(3);
    expect(errors).toEqual([]);
    expect(events.some(e=>e.kind==='proposal')).toBe(false);
  } finally {client.stop();calls.close(owner);db.close();}
});

test('Ответ об источнике относится только к предыдущему вопросу этого звонка',()=>{
  const dialog=new WorkoutDialogue(), fixture={lookup:()=>plan};
  expect(dialog.answer(source,fixture)).toBeUndefined();
  expect(dialog.answer(question,fixture)).toBe(plan);
  expect(new WorkoutDialogue().answer(source,fixture)).toBeUndefined();
  expect(dialog.answer('Который час?',fixture)).toBeUndefined();
  expect(dialog.answer(source,fixture)).toBeUndefined();
  expect(dialog.answer('Нет, не говори, какая у меня завтра тренировка?',fixture)).toBeUndefined();
  expect(dialog.answer(question,{lookup:()=>unavailable})).toBe(unavailable);
  expect(dialog.answer(source,fixture)).toBe(unavailable);
});
