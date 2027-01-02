import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,spyOn,test} from 'bun:test';
import {openDatabase} from './database';
import {VoiceCalls} from './calls';
import {localInput} from './call-conversation';
import {localModel} from './call-model.js';
import {Realtime} from './realtime';
import {grantDataset,publishKnowledge} from './knowledge';
import type {Providers} from './cascade';
import {Sessions} from './sessions';
import type {VoiceActions} from './voice-knowledge';

const pcm=Buffer.alloc(4800,12).toString('base64');
const question='Какая завтра тренировка?';
const flush=()=>Bun.sleep(0);
const cleanup:Array<()=>void>=[];
afterEach(()=>{while(cleanup.length) cleanup.pop()!();});

type Route='chat-realtime'|'chat-live'|'chat-local'|'native'|'cascade'|'pag';
async function start(route:Route,read=async(_signal:AbortSignal)=>Buffer.alloc(2400)){
  const db=openDatabase(':memory:');
  const voice=new VoiceCalls(db,()=>{});
  const events:any[]=[],sent:any[]=[],spoken:string[]=[],heavy:any[]=[],prompts:any[]=[],tts:string[]=[];
  const finals:string[][]=[],sockets:any[]=[];
  const owner=(e:object)=>events.push(e);
  const sessions=new Sessions(db,{turns:{claude:async()=>false},checkModel:async()=>{},onChange(){},onEvent(){}});
  const root=mkdtempSync(join(tmpdir(),'call-secretary-'));
  cleanup.push(()=>rmSync(root,{recursive:true,force:true}));
  sessions.load(root);
  sessions.setFastMode(true);
  db.run("INSERT INTO sessions(id,folder,harness,model,status) VALUES(2,'/synthetic/plan','claude','opus','idle')");
  grantDataset(db,2,'plan','UTC',['тренировка']);
  const day=new Date(Date.now()+86400000).toISOString().slice(0,10);
  publishKnowledge(db,2,{key:'plan',expected:0,validUntil:new Date(Date.now()+3600000).toISOString(),
    entries:[{day,answer:'**Прогулка**.',source:'Маяк'}]});
  const session=sessions.get(1);
  spyOn(session,'send').mockImplementation((...args)=>{heavy.push(args);return undefined;});
  const actions:VoiceActions[]=[];
  const lookup=session.callKnowledge.bind(session);
  spyOn(session,'callKnowledge').mockImplementation((stream,callId,id,text,action?:VoiceActions)=>{
    finals.push([text,id]);
    if(text==='Действие' && action) {
      actions.push(action);
      return '';
    }
    if(text==='Длинный') return 'Начало. '+'Хвост. '.repeat(60);
    if(text==='Повтор') return '';
    if(text==='Ошибка') throw Error('Приватная ошибка');
    return lookup(stream,callId,id,text,action);
  });
  const llm=route==='pag'?'voice-pag/sample':'dialogue';
  let transcript:Promise<string>=Promise.resolve(question);
  const openAsr:Providers['openAsr']=id=>{
    expect(id).toBe(route==='chat-local'?localModel:'mic');
    const final=transcript;
    return {ready:Promise.resolve(),audio(){},stop(){},finish:()=>final};
  };
  const cloud:Providers={
    catalog:()=>({asr:[{id:'mic',name:'mic'}],llm:[{id:llm,name:llm}],tts:[{id:'out',name:'out',voices:['marin']}]}),
    openAsr,
    async generateCloud(id,messages,_,delta){
      prompts.push({id,messages});
      delta('Общий ответ');
      return messages.at(-1)?.content==='Уточнение'?'delegate':'answer';
    },
    async speakCloud(ttsId,voice,text,_,emit){tts.push([ttsId,voice,text].join('/'));emit('AAA=');},
  };
  if(route==='chat-local'){
    const asr=spyOn(localInput,'openAsr').mockImplementation(openAsr);
    cleanup.push(()=>asr.mockRestore());
  }
  const native=route==='chat-live'?'gpt-live-1':'gpt-realtime';
  const rt=new Realtime(voice,e=>events.push(e),{
    SECRETARY_REALTIME_MODEL:native,SECRETARY_REALTIME_KEY:'test',
    SECRETARY_REALTIME_ENDPOINT:'wss://gateway.invalid/v1/realtime',
  },()=>{
    const socket:any={readyState:1,bufferedAmount:0,close(){},send(data:string){sent.push(JSON.parse(data));}};
    sockets.push(socket);
    return socket;
  },{list:()=>[]} as any,undefined,cloud,undefined,undefined,async(text,signal)=>{
    spoken.push(text);
    return read(signal);
  },sessions);
  const chat=route.startsWith('chat-');
  const model=route==='chat-local' ? localModel
    : chat ? 'secretary-chat/'+native
    : route==='native' ? native
    : {mode:'cascade' as const,asr:'mic',tts:'out',llm};
  const cmd={id:1,callId:crypto.randomUUID(),streamId:crypto.randomUUID(),model,voice:chat?'default':'marin'};
  voice.start(cmd,owner);
  const close=()=>{rt.close(owner);voice.close(owner);};
  cleanup.push(()=>{close();db.close();});
  const receive=(type:string,data={},ws=sockets.at(-1))=>ws.onmessage({data:JSON.stringify({type,...data})});
  if(typeof model==='string') expect((await rt.models(cmd)).models.find(m=>m.id===model)?.voices).toContain(cmd.voice);
  const ready=rt.start(cmd,owner);
  if(route==='native'||route==='chat-realtime'){sockets[0].onopen();receive('session.updated');}
  await ready;
  const stream=rt.stream(cmd,owner);
  function begin(text:string|Promise<string>=question,target=stream) {
    const id=crypto.randomUUID();
    transcript=Promise.resolve(text);
    target.audio(pcm,id);
    return id;
  }
  const complete=(id:string,text=question)=>receive('conversation.item.input_audio_transcription.completed',{item_id:id,transcript:text});
  async function say(text=question){
    const id=begin(text);
    stream.commit(id);
    stream.commit(id);
    if(route==='native'||route==='chat-realtime'){
      receive('input_audio_buffer.committed',{item_id:id});
      receive('conversation.item.input_audio_transcription.delta',{item_id:id,delta:'Черновик'});
      complete(id,text);complete(id,text);
    }
    await flush();
    return id;
  }
  return {actions,events,sent,spoken,heavy,prompts,tts,finals,sockets,stream,say,begin,complete,receive,close,rt,day,cmd,voice,sessions,owner,llm};
}

for(const route of ['chat-realtime','chat-local'] as const){
  test(route+' проверяет финал один раз, читает локально и не передаёт ответ в следующий ход',async()=>{
    const f=await start(route);
    const id=await f.say();
    const call=f.voice.requireActive(f.cmd,f.owner);
    expect(call.turnIds.has(id)).toBe(true);
    expect(call.finalized.has(id)).toBe(true);
    const messages=f.voice.transcript(f.cmd).messages;
    expect(messages.map(m=>m.role)).toEqual(['user','assistant']);
    expect(messages[0].text).toBe(question);
    expect(messages[1].text).toContain(f.day);
    expect(messages[1].text).toContain('Маяк');
    expect(f.finals).toEqual([[question,id]]);
    expect(f.events.filter(e=>e.turnId===id).map(e=>e.kind).filter(k=>k!=='thinking'))
      .toEqual(['secretaryStart','done','secretaryAudio','secretaryEnd']);
    expect(f.spoken.join(' ')).toMatch(/Прогулка.*Маяк/s);
    expect([f.heavy,f.prompts,f.tts]).toEqual([[],[],[]]);
    const next=await f.say('Почему небо голубое?');
    expect(f.heavy).toHaveLength(1);
    expect(f.heavy[0][2].clientMessageId).toBe(next);
    expect(f.sent.some(e=>e.type==='response.create')).toBe(false);
    expect([f.prompts,f.tts]).toEqual([[],[]]);
    expect(f.finals.map(x=>x[1])).toEqual([id,next]);
    expect([...call.finalized]).toEqual(f.finals.map(x=>x[1]));
    expect(JSON.stringify([f.sent,f.prompts,f.tts,f.events])).not.toMatch(/Маяк|Прогулка|тренировка/);
  });

  test(route+' уточняет источник в том же потоке без внешнего ответа',async()=>{
    const f=await start(route);
    await f.say();
    await f.say('Откуда ты это знаешь?');
    const messages=f.voice.transcript(f.cmd).messages;
    expect(messages).toHaveLength(4);
    expect(messages[3].text).toContain('Маяк');
    expect(messages[3].text).not.toContain('Прогулка');
    expect(f.events.filter(e=>e.kind==='secretaryEnd')).toHaveLength(2);
    expect([f.heavy,f.prompts,f.tts]).toEqual([[],[],[]]);
  });

  test(route+' повтор и ошибка проверки не разрешают обычную доставку',async()=>{
    const f=await start(route);
    await f.say('Повтор');
    await f.say('Ошибка');
    expect(f.finals).toHaveLength(2);
    expect([f.heavy,f.prompts,f.tts,f.spoken]).toEqual([[],[],[],[]]);
    expect(f.events.filter(e=>e.kind==='task')).toHaveLength(1);
    expect(JSON.stringify(f.events)).not.toContain('Приватная');
  });

  for(const action of ['cancel','audio','close']) test(route+' прерывает Piper без хвоста при '+action,async()=>{
    const pending=Promise.withResolvers<Buffer>();
    let reading:AbortSignal|undefined;
    const f=await start(route,async signal=>{reading=signal;return pending.promise;});
    const id=await f.say();
    f.stream.cancel(0,crypto.randomUUID());
    expect(reading?.aborted).toBe(false);
    if(action==='audio') f.begin();
    else if(action==='cancel') f.stream.cancel(0,id);
    else f.close();
    expect(reading?.aborted).toBe(true);
    pending.resolve(Buffer.alloc(2400));
    await flush();
    expect(f.events.some(e=>['secretaryAudio','secretaryEnd','task'].includes(e.kind))).toBe(false);
  });
}

test('Голосовой чат через Realtime не присваивает позднее подтверждение отменённой реплики соседней',async()=>{
  const f=await start('chat-realtime');
  const old=f.begin();
  f.stream.commit(old);
  f.stream.cancel(0,old);
  const id=f.begin();
  f.stream.commit(id);
  for(const item_id of [old,id]) f.receive('input_audio_buffer.committed',{item_id});
  f.complete(old,'Устарело');f.complete(id);
  await flush();
  expect(f.finals).toEqual([[question,id]]);
  expect(f.heavy).toHaveLength(0);
});

test('Локальный голосовой чат игнорирует запоздалый результат ASR после перебивания',async()=>{
  const f=await start('chat-local');
  const late=Promise.withResolvers<string>();
  const old=f.begin(late.promise);
  f.stream.commit(old);
  await flush();
  const id=await f.say();
  late.resolve('Устарело');
  await flush();
  expect(f.finals).toEqual([[question,id]]);
  expect(f.prompts).toHaveLength(0);
});

test('Голосовой чат через Live передаёт PCM до commit один раз, отбрасывает отменённый сокет и ждёт финала',async()=>{
  const f=await start('chat-live');
  const open=()=>{f.sockets.at(-1).onopen();f.receive('session.started');};
  const delta=(delta:string,ws?:any)=>f.receive('session.input_transcript.delta',{delta},ws);
  const old=f.begin();
  open();
  delta('Устарело');
  f.stream.commit(old);
  f.stream.cancel(0,old);
  const id=f.begin();
  open();
  delta('Ещё',f.sockets[0]);
  delta('Какая завтра ');
  expect(f.sent.filter(e=>e.type==='session.input_audio.append')).toHaveLength(2);
  expect(f.finals).toEqual([]);
  f.stream.commit(id);f.stream.commit(id);
  delta('тренировка?');
  const deadline=performance.now()+4000;
  while(!f.spoken.length && performance.now()<deadline) await Bun.sleep(20);
  delta('Лишнее');
  expect(f.finals).toEqual([[question,id]]);
  expect(f.spoken.join(' ')).toMatch(/Прогулка.*Маяк/s);
  expect(f.heavy).toHaveLength(0);
  expect(f.sent.filter(e=>e.audio && Buffer.from(e.audio,'base64').some(Boolean))).toHaveLength(6);
},5000);

test('Отмена между частями Piper не блокирует следующий ответ и не выпускает хвост',async()=>{
  const tail=Promise.withResolvers<Buffer>();
  let count=0;
  const f=await start('chat-realtime',async()=>++count===2 ? tail.promise : Buffer.alloc(2400));
  const first=await f.say('Длинный');
  expect(count).toBe(2);
  f.stream.cancel(0,first);
  const next=await f.say();
  expect(f.events.filter(e=>e.kind==='secretaryEnd').map(e=>e.turnId)).toEqual([next]);
  tail.resolve(Buffer.alloc(2400));
  await flush();
  expect(f.events.filter(e=>e.kind==='secretaryAudio').map(e=>e.turnId)).toEqual([first,next]);
});

test('Обрыв Realtime во время синтеза гасит звук и закрывает приём расшифровок',async()=>{
  const pending=Promise.withResolvers<Buffer>();
  const f=await start('chat-realtime',()=>pending.promise);
  const id=await f.say();
  f.sockets[0].onclose();
  f.complete(id);
  pending.resolve(Buffer.alloc(2400));
  await flush();
  expect(f.finals).toEqual([[question,id]]);
  expect(f.events.some(e=>e.kind==='secretaryAudio')).toBe(false);
  expect(f.events.some(e=>e.kind==='error' && e.closed)).toBe(true);
});

test('Сбой Piper не отправляет сохранённый ответ в облако и не запускает агента',async()=>{
  const f=await start('chat-local',async()=>Buffer.alloc(0));
  await f.say();
  expect(f.events.filter(e=>e.kind==='task').map(e=>e.message)).toEqual(['Не удалось озвучить ответ. Он сохранён в истории.']);
  expect([f.heavy,f.tts,f.prompts]).toEqual([[],[],[]]);
});

for(const route of ['chat-realtime','chat-local','chat-live'] as const) test(route+' отмена до commit исключает повтор входа',async()=>{
  const f=await start(route);
  const id=f.begin();
  f.stream.cancel(0,id);
  f.stream.audio(pcm,id);
  f.stream.commit(id);
  await flush();
  expect(f.finals).toHaveLength(0);
  expect(f.voice.requireActive(f.cmd,f.owner).turnIds.has(id)).toBe(true);
});

test('После завершения звонка опоздавший финал не уходит ни в Fast, ни в облако',async()=>{
  const f=await start('chat-local');
  const late=Promise.withResolvers<string>();
  const id=f.begin(late.promise);
  f.stream.commit(id);
  await flush();
  f.voice.close(f.owner);
  late.resolve(question);
  await flush();
  expect([f.finals,f.spoken,f.heavy,f.prompts,f.tts]).toEqual([[],[],[],[],[]]);
});

test('Закрытие потока при действующем звонке исключает поздний ASR и перенос контекста',async()=>{
  const f=await start('chat-local');
  await f.say();
  const late=Promise.withResolvers<string>();
  const id=f.begin(late.promise);
  f.stream.commit(id);
  await flush();
  f.rt.close(f.owner);
  const call=f.voice.requireActive(f.cmd,f.owner);
  expect(call.knowledgeStream).toBeUndefined();
  const cmd={...f.cmd,streamId:crypto.randomUUID()};
  await f.rt.start(cmd,f.owner);
  late.resolve(question);
  await flush();
  expect(call.finalized.has(id)).toBe(false);
  const next=f.rt.stream(cmd,f.owner);
  const source=f.begin('Откуда ты это знаешь?',next);
  next.commit(source);
  await flush();
  expect(f.finals).toHaveLength(2);
  expect(f.finals[1][1]).toBe(source);
  expect(f.voice.transcript(cmd).messages).toHaveLength(2);
  expect(f.heavy.length+f.prompts.length).toBe(1);
});

test('Голосовой чат через Realtime отбрасывает финал без регистрации turnId, включая обычный маршрут',async()=>{
  const f=await start('chat-realtime');
  const call=f.voice.requireActive(f.cmd,f.owner);
  const id=f.begin();
  f.stream.commit(id);
  f.receive('input_audio_buffer.committed',{item_id:id});
  expect(call.turnIds.delete(id)).toBe(true);
  f.complete(id);
  await flush();
  expect(call.finalized.has(id)).toBe(false);
  expect([f.finals,f.heavy,f.spoken,f.voice.transcript(f.cmd).messages]).toEqual([[],[],[],[]]);
});

test('Перебитый обычный ответ не начинает озвучку в следующем быстром ходе',async()=>{
  const f=await start('chat-realtime');
  await f.say('Как дела?');
  const late=f.heavy[0][2].speechTarget.localReply;
  const id=f.begin();
  late('Устаревший ответ');
  f.stream.commit(id);
  f.receive('input_audio_buffer.committed',{item_id:id});
  f.complete(id);
  await flush();
  expect(f.spoken.join(' ')).not.toContain('Устаревший ответ');
  expect(f.events.filter(e=>e.kind==='secretaryAudio').map(e=>e.turnId)).toEqual([id]);
});

for(const route of ['chat-realtime','chat-local'] as const) test(route+' пустой финал обрывает контекст без дублирования',async()=>{
  const f=await start(route);
  await f.say();
  await f.say('');
  expect(f.voice.transcript(f.cmd).messages).toHaveLength(2);
  expect(f.heavy.length+f.prompts.length).toBe(0);
  await f.say('Откуда ты это знаешь?');
  expect(f.heavy.length+f.prompts.length).toBe(1);
  expect(f.events.filter(e=>e.kind==='secretaryStart')).toHaveLength(1);
});

for(const route of ['chat-realtime','chat-live','chat-local'] as const){
  test(route+' виртуальное действие отвечает один раз после финала по исходному turnId',async()=>{
    const f=await start(route);
    const id=await f.say('Действие');
    if(route==='chat-live'){
      f.sockets[0].onopen();
      f.receive('session.started');
      f.receive('session.input_transcript.delta',{delta:'Дей'});
      expect(f.actions).toHaveLength(0);
      f.receive('session.input_transcript.delta',{delta:'ствие'});
      const deadline=performance.now()+4000;
      while(!f.finals.length && performance.now()<deadline) await Bun.sleep(20);
    }
    expect(f.finals).toEqual([['Действие',id]]);
    expect(f.actions).toHaveLength(1);
    expect(f.spoken).toEqual([]);
    const [action]=f.actions;
    f.stream.cancel(0,crypto.randomUUID());
    expect(action.active()).toBe(true);
    action.reply('Готово локально.');
    action.reply('Дубликат');
    await flush();
    expect(action.active()).toBe(false);
    expect(f.spoken).toEqual(['Готово локально.']);
    expect(f.events.filter(e=>e.turnId===id && e.kind!=='thinking').map(e=>e.kind))
      .toEqual(['done','secretaryStart','secretaryAudio','secretaryEnd']);
    expect([f.heavy,f.prompts,f.tts]).toEqual([[],[],[]]);
    expect(JSON.stringify([f.sent,f.events])).not.toContain('Готово локально');
  },6000);
}

for(const mode of ['cancel','audio','stop','end','disconnect']) test('Поздний результат действия подавлен после '+mode,async()=>{
  const f=await start(mode==='disconnect'?'chat-realtime':'chat-local');
  const id=await f.say('Действие');
  const [action]=f.actions;
  expect(action.active()).toBe(true);
  action.signal.addEventListener('abort',()=>action.reply('Устарело'));
  if(mode==='cancel') f.stream.cancel(0,id);
  if(mode==='audio') f.begin();
  if(mode==='stop') f.rt.close(f.owner);
  if(mode==='end') f.voice.close(f.owner);
  if(mode==='disconnect') f.sockets[0].onclose();
  expect(action.signal.aborted).toBe(true);
  expect(action.active()).toBe(false);
  action.reply('Поздно');
  await flush();
  expect([f.spoken,f.heavy,f.prompts,f.tts]).toEqual([[],[],[],[]]);
  expect(f.events.some(e=>e.kind.startsWith('secretary'))).toBe(false);
});

test('Отмена старого действия не закрывает новое, отмена во время Piper гасит хвост',async()=>{
  const pending=Promise.withResolvers<Buffer>();
  let reading:AbortSignal|undefined;
  const f=await start('chat-local',async signal=>{reading=signal;return pending.promise;});
  const old=await f.say('Действие');
  const id=await f.say('Действие');
  const [a,b]=f.actions;
  f.stream.cancel(0,old);
  expect(a.signal.aborted).toBe(true);
  expect(b.active()).toBe(true);
  a.reply('Старое');
  b.reply('Новое');
  await flush();
  expect(f.spoken).toEqual(['Новое']);
  f.stream.cancel(0,id);
  expect(reading?.aborted).toBe(true);
  pending.resolve(Buffer.alloc(2400));
  await flush();
  expect(f.events.some(e=>['secretaryAudio','secretaryEnd'].includes(e.kind))).toBe(false);
});

test('Прерванное действие отделяет контекст следующего вопроса от старой публикации',async()=>{
  const f=await start('chat-realtime');
  await f.say();
  await f.say('Действие');
  const next=await f.say('Откуда ты это знаешь?');
  expect(f.actions[0].signal.aborted).toBe(true);
  expect(f.heavy).toHaveLength(1);
  expect(f.heavy[0][2].clientMessageId).toBe(next);
  expect(f.events.filter(e=>e.kind==='secretaryStart')).toHaveLength(1);
});

test('Отзыв после начала синтеза виртуального ответа останавливает Piper до первого PCM',async()=>{
  const pcm=Promise.withResolvers<Buffer>();
  let reading:AbortSignal|undefined;
  const f=await start('chat-realtime',async signal=>{reading=signal;return pcm.promise;});
  const id=await f.say('Действие');
  const access=new AbortController();
  f.actions[0].reply('Имитация.',access.signal);
  await flush();
  expect(reading?.aborted).toBeFalse();
  access.abort();
  expect(reading?.aborted).toBeTrue();
  pcm.resolve(Buffer.alloc(2400));
  await flush();
  expect(f.events.some(e=>e.kind==='deviceAborted' && e.turnId===id)).toBeTrue();
  expect(f.events.some(e=>e.kind==='secretaryAudio')).toBeFalse();
});

test('Fast не перехватывает аудио и выбранный голос Native',async()=>{
  const f=await start('native');
  const id=await f.say('Действие');
  expect(f.sent[0].session.audio.output.voice).toBe('marin');
  expect(f.sent.filter(e=>e.type==='input_audio_buffer.append')).toEqual([{type:'input_audio_buffer.append',audio:pcm}]);
  expect(f.sent.filter(e=>e.type==='response.create')).toHaveLength(1);
  const response={id:'native-answer',status:'completed'};
  f.receive('response.created',{response});
  f.receive('response.output_audio.delta',{response_id:response.id,item_id:'voice',delta:pcm});
  f.receive('response.output_audio_transcript.done',{response_id:response.id,item_id:'voice',transcript:'Ответ модели'});
  f.receive('response.done',{response});
  expect(f.events.filter(e=>e.kind==='audio').map(e=>[e.turnId,e.audio])).toEqual([[id,pcm]]);
  expect([f.finals,f.actions,f.heavy,f.spoken]).toEqual([[],[],[],[]]);
});

for(const route of ['cascade','pag'] as const){
  test(route+' при включённом Fast использует выбранные LLM и TTS, делегирует только после согласия',async()=>{
    const f=await start(route);
    const first=await f.say('Действие');
    expect(f.prompts.map(p=>p.id)).toEqual([f.llm]);
    expect(f.tts).toEqual(['out/marin/Общий ответ']);
    f.stream.played(first);
    const id=await f.say('Уточнение');
    const offer=f.events.find(e=>e.kind==='proposal');
    expect(offer).toMatchObject({action:'handoff',text:'Уточнение'});
    expect(f.heavy).toHaveLength(0);
    const accept={action:'handoff' as const,token:offer.token,task:0,text:''};
    await f.stream.decision(accept);
    await expect(f.stream.decision(accept)).rejects.toThrow();
    expect(f.heavy).toHaveLength(1);
    expect(f.heavy[0][2].clientMessageId).toBe(id);
    expect(f.tts).toEqual(['out/marin/Общий ответ']);
    expect([f.finals,f.actions,f.spoken]).toEqual([[],[],[]]);
  });

  for(const stop of ['audio','cancel','close']) test(route+' не передаёт опоздавший ASR в Fast или LLM после '+stop,async()=>{
    const f=await start(route);
    const late=Promise.withResolvers<string>();
    const id=f.begin(late.promise);
    f.stream.commit(id);
    await flush();
    if(stop==='audio') f.begin();
    else if(stop==='cancel') f.stream.cancel(0,id);
    else f.close();
    late.resolve('Действие');
    await flush();
    expect([f.finals,f.actions,f.spoken,f.heavy,f.prompts,f.tts]).toEqual([[],[],[],[],[],[]]);
    expect(f.events.some(e=>e.kind==='proposal')).toBeFalse();
  });
}
