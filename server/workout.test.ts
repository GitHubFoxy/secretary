import {piperReport} from './speech';
import {transcribe} from './voice';
import {test,expect} from 'bun:test';
import {openDatabase} from './database';
import {VoiceCalls} from './calls';
import {Realtime} from './realtime';
import {LiveBridge} from './live-bridge';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {LiveChat} from './live-chat';

const phrase='Какая у меня завтра тренировка?';
const days=['Пн','Вт','Ср','Чт','Пт','Сб','Вс'];
const plan=['Плавание','Бег и растяжка','Йога','Силовая','Пилатес','Теннис','Велосипед'];
const now=new Date('2026-12-27T18:01:00Z'); // Monday in Krasnoyarsk, Sunday in UTC
const answer='Завтра по плану — бег и растяжка.';
// Optional offline pass on a Host with local Piper and GigaAM installed.
function wav(pcm:Buffer) {
  const header=Buffer.from('524946460000000057415645666d74201000000001000100c05d000080bb0000020010006461746100000000','hex');
  header.writeUInt32LE(pcm.length+36,4);
  header.writeUInt32LE(pcm.length,40);
  return Buffer.concat([header,pcm]);
}

function fixture() {
  const root=mkdtempSync(tmpdir()+'/workout-');
  const db=openDatabase(':memory:');
  const sessions={list:()=>[{id:9,parent_id:1,name:'Mentor',folder:root,node_id:null,hidden:false,harness:'codex'}]};
  const chat=new LiveChat(sessions as any,db);
  const bind=root+'/binding.json';
  writeFileSync(bind,JSON.stringify({mentor:9,folder:root,file:'week.md',timeZone:'Asia/Krasnoyarsk'}),{mode:0o600});
  function save(list:string[]){
    writeFileSync(root+'/week.md',['| День | Тренировка |','|---|---|',...list.map((x,i)=>'| **'+days[i]+'** | '+x+' |')].join('\n'));
  }
  save(plan);
  const spoken:string[]=[],events:any[]=[],sent:any[]=[];
  const pcm=Buffer.alloc(4800,12);
  const reader=async(text:string)=>{spoken.push(text);return pcm;};
  const source=(at=now)=>chat.tomorrowWorkout(at,bind);
  const tasks={list:()=>[],run:()=>{throw Error('Не создавать поручение')}} as any;
  const calls=new VoiceCalls(db,()=>{});
  const owner=(e:any)=>events.push(e);
  return {db,chat,source,save,spoken,events,sent,reader,tasks,calls,owner,pcm,
    cleanup(){calls.close(owner);db.close();rmSync(root,{recursive:true});}};
}

for(const mode of ['Native','Cascade','PAG']) for(const state of ['plan','empty','unavailable'])
test(mode+' '+state+' — '+phrase,async()=>{
  const f=fixture();
  if(state==='empty') f.save(['Плавание']);
  if(state==='unavailable') f.chat.threads=()=>[];
  const offline=state==='plan' && process.env.SECRETARY_TEST_LOCAL_AUDIO==='1';
  const audio=offline ? await piperReport(phrase,AbortSignal.timeout(8000)) : f.pcm;
  const packets:Buffer[]=[];
  async function recognize(data:Buffer) {
    return offline ? await transcribe(wav(data)) : phrase;
  }
  let lookups=0;
  const ws:any={readyState:1,bufferedAmount:0,send(s:string){
    const event=JSON.parse(s);
    if(event.type==='input_audio_buffer.append') packets.push(Buffer.from(event.audio,'base64'));
    f.sent.push(event);
  },close(){}};
  const llm=mode==='PAG'?'voice-pag/alpha':'alpha';
  const pipeline={mode:'cascade' as const,llm,tts:'tts',asr:'asr'};
  const cloud:any={catalog:()=>({llm:[{id:llm}],asr:[{id:'asr'}],tts:[{id:'tts',voices:['marin']}]}),
    openAsr:()=>({ready:Promise.resolve(),audio(x:string){packets.push(Buffer.from(x,'base64'));},stop(){},finish:()=>recognize(Buffer.concat(packets))}),
    generateCloud:async()=>{f.sent.push('LLM');throw Error()},speakCloud:async()=>{f.sent.push('TTS');throw Error()}};
  const rt=new Realtime(f.calls,()=>{},{SECRETARY_REALTIME_MODEL:'gpt-realtime',SECRETARY_REALTIME_ENDPOINT:'wss://gateway.invalid/v1/realtime',SECRETARY_REALTIME_KEY:'test'},
    ()=>ws,f.tasks,f.chat,cloud,undefined,undefined,offline ? async(text,signal)=>{
      f.spoken.push(text);
      return piperReport(text,signal);
    } : f.reader,()=>{lookups++;return f.source();});
  const cmd={id:1,callId:crypto.randomUUID(),streamId:crypto.randomUUID(),model:mode==='Native'?'gpt-realtime':pipeline,voice:'marin'};
  const receive=(type:string,extra={})=>ws.onmessage({data:JSON.stringify({type,...extra})});
  try {
    f.calls.start(cmd,f.owner);
    const start=rt.start(cmd,f.owner);
    if(mode==='Native'){ws.onopen();receive('session.updated');}
    await start;
    const stream=rt.stream(cmd,f.owner), id=crypto.randomUUID();
    for(let i=0;i<audio.length;i+=4800) stream.audio(audio.subarray(i,i+4800).toString('base64'),id);
    stream.commit(id);stream.commit(id);
    if(mode==='Native'){
      receive('input_audio_buffer.committed',{item_id:id});
      const transcript=await recognize(Buffer.concat(packets));
      expect(transcript.replace(/[?.!]$/, '')).toBe(phrase.slice(0,-1));
      for(let i=0;i<2;i++)receive('conversation.item.input_audio_transcription.completed',{item_id:id,transcript});
    }
    for(let n=0;n<500 && !f.events.some(e=>e.kind==='done');n++) await Bun.sleep(10);
    expect(Buffer.concat(packets).equals(audio)).toBe(true);
    expect(lookups).toBe(1);
    expect(f.spoken).toEqual([state==='plan'?answer:state==='empty'?'В плане нет записи о тренировке на завтра.':'Сейчас не могу проверить план тренировок.']);
    const frames=f.events.filter(e=>e.kind==='audio');
    expect(f.events.filter(e=>e.kind==='done')).toHaveLength(1);
    if(offline) {
      const result=wav(Buffer.concat(frames.map(e=>Buffer.from(e.audio,'base64'))));
      expect((await transcribe(result)).replace(/[—.,:]/g,'').replace(/\s+/g,' ')).toBe('Завтра по плану бег и растяжка');
    } else expect(frames).toHaveLength(1);
    expect(f.events.some(e=>['task','proposal','error'].includes(e.kind))).toBe(false);
    expect(f.sent.some(e=>typeof e==='string'||e.type==='response.create')).toBe(false);
    expect(JSON.stringify(f.sent)).not.toContain('растяжка');
  } finally {rt.close(f.owner);f.cleanup();}
});

test('Live — один ответ, даже при повторном делегировании и ложном ответе модели',async()=>{
  const f=fixture();
  const b=new LiveBridge(f.tasks,e=>f.sent.push(e),f.owner,()=>{},f.chat,undefined,{lookup:f.source,read:f.reader});
  try {
    const split=phrase.indexOf(' тренировка');
    b.receive({type:'session.input_transcript.delta',delta:phrase.slice(0,split)});
    b.receive({type:'session.output_audio.delta',delta:'wrong'});
    b.receive({type:'session.output_transcript.delta',delta:'Выходной'});
    expect(f.events).toEqual([]);
    b.receive({type:'session.input_transcript.delta',delta:phrase.slice(split)});
    for(let i=0;i<2;i++) b.receive({type:'session.delegation.created',requiresResult:true,delegation:{id:'d',target:'client'}});
    b.receive({type:'session.output_audio.delta',delta:'wrong'});
    await Bun.sleep(2050);
    expect(f.spoken).toEqual([answer]);
    expect(f.events).toEqual([{kind:'liveAudio',audio:f.pcm.toString('base64')}]);
    expect(JSON.stringify(f.sent)).not.toContain('растяжка');
    b.receive({type:'session.input_transcript.delta',delta:'А'});
    b.receive({type:'session.output_audio.delta',delta:'wrong'});
    b.receive({type:'session.input_transcript.delta',delta:' откуда ты это знаешь?'});
    await Bun.sleep(2050);
    expect(f.spoken).toEqual([answer,'Я посмотрел план тренировок на неделю. Разовые изменения там могут быть не указаны.']);
    expect(f.events.map(e=>e.audio)).toEqual(Array(2).fill(f.pcm.toString('base64')));
    expect(JSON.stringify(f.sent)).not.toContain('растяжка');
  } finally {b.close();f.cleanup();}
});

test('недельный план — разные дни, нет записи, источник недоступен',()=>{
  const f=fixture();
  try {
    expect(f.source()).toBe(answer);
    f.save(['Плавание']);
    expect(f.source()).toBe('В плане нет записи о тренировке на завтра.');
    f.save(['Плавание','Отдых']);
    expect(f.source()).toBe('Завтра по плану — отдых.');
    f.chat.threads=()=>[];
    expect(f.source()).toBe('Сейчас не могу проверить план тренировок.');
  } finally {f.cleanup();}
});

test('завтра зависит от часового пояса, а не от даты UTC',()=>{
  const f=fixture();
  try {
    expect(f.source()).toBe(answer);
    expect(f.source(new Date('2026-12-27T16:59:59Z'))).toBe('Завтра по плану — плавание.');
    expect(f.source(new Date('2026-12-28T17:00:00Z'))).toBe('Завтра по плану — йога.');
  } finally {f.cleanup();}
});
