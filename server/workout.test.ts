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
  let lookups=0;
  const ws:any={readyState:1,bufferedAmount:0,send:(s:string)=>f.sent.push(JSON.parse(s)),close(){}};
  const llm=mode==='PAG'?'voice-pag/alpha':'alpha';
  const pipeline={mode:'cascade' as const,llm,tts:'tts',asr:'asr'};
  const cloud:any={catalog:()=>({llm:[{id:llm}],asr:[{id:'asr'}],tts:[{id:'tts',voices:['marin']}]}),
    openAsr:()=>({ready:Promise.resolve(),audio(){},stop(){},finish:async()=>phrase}),
    generateCloud:async()=>{f.sent.push('LLM');throw Error()},speakCloud:async()=>{f.sent.push('TTS');throw Error()}};
  const rt=new Realtime(f.calls,()=>{},{SECRETARY_REALTIME_MODEL:'gpt-realtime',SECRETARY_REALTIME_ENDPOINT:'wss://gateway.invalid/v1/realtime',SECRETARY_REALTIME_KEY:'test'},
    ()=>ws,f.tasks,f.chat,cloud,undefined,undefined,f.reader,()=>{lookups++;return f.source();});
  const cmd={id:1,callId:crypto.randomUUID(),streamId:crypto.randomUUID(),model:mode==='Native'?'gpt-realtime':pipeline,voice:'marin'};
  const receive=(type:string,extra={})=>ws.onmessage({data:JSON.stringify({type,...extra})});
  try {
    f.calls.start(cmd,f.owner);
    const start=rt.start(cmd,f.owner);
    if(mode==='Native'){ws.onopen();receive('session.updated');}
    await start;
    const stream=rt.stream(cmd,f.owner), id=crypto.randomUUID();
    stream.audio(f.pcm.toString('base64'),id);stream.commit(id);stream.commit(id);
    if(mode==='Native'){
      receive('input_audio_buffer.committed',{item_id:id});
      for(let i=0;i<2;i++)receive('conversation.item.input_audio_transcription.completed',{item_id:id,transcript:phrase});
    }
    await Bun.sleep(20);
    expect(lookups).toBe(1);
    expect(f.spoken).toEqual([state==='plan'?answer:state==='empty'?'В плане нет записи о тренировке на завтра.':'Сейчас не могу проверить план тренировок.']);
    expect(f.events.filter(e=>e.kind==='audio')).toHaveLength(1);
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
