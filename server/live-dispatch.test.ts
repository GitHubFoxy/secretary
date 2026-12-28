import { createDispatcher } from './mcp';
import { VoiceTools } from './voice-tools';
import {liveTestClock} from './test-fixtures/live-test-clock';
import { setSpecialistModel } from './persona';
import { chatTranscript } from './chat';
import { LiveChat } from './live-chat';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from './database';
import { VoiceCalls } from './calls';
import { Sessions } from './sessions';
import { Realtime } from './realtime';
import { LiveTasks } from './live-tasks';
import type { TurnOptions } from './harness';

test('GPT-Live → подтверждение владельца → настоящий диспетчер → отчёт, переподключение и адресная отмена', async () => {
  const root = mkdtempSync(join(tmpdir(),'live-test-'));
  const db = openDatabase(':memory:');
  const turns:{options:TurnOptions;text:string;finish:(answer:string)=>void}[] = [];
  let rejectModel = true;
  const sessions = new Sessions(db, {
    turns:{claude:(options,text)=>new Promise(resolve=>{
      options.onSessionId(crypto.randomUUID());
      options.onDispatching();
      options.onAccepted();
      turns.push({options,text,finish(answer){options.onEvent({type:'result',result:answer}); resolve(true);}});
      options.stop.addEventListener('abort',()=>resolve(false),{once:true});
    })},
    checkModel: async()=>{ if (rejectModel) throw new Error('model unavailable'); }, onEvent(){}, onChange(){},
  });
  sessions.load(root);
  setSpecialistModel(root,{harness:'claude',model:'opus',reasoning:'high'});
  const calls = new VoiceCalls(db,()=>{});
  const tasks = new LiveTasks(sessions, db);
  const model = 'openai/gpt-live-1';
  const client:any[] = [], provider:any[] = [];
  const owner = (e:object)=>{client.push(e);};
  let ws:WebSocket;
  let opened = 0, closed = 0;
  const rt = new Realtime(calls,e=>sessions.get(1).emit(e),{
    SECRETARY_REALTIME_MODEL:model,SECRETARY_REALTIME_ENDPOINT:'wss://mock.invalid/v1/live/sessions',SECRETARY_REALTIME_KEY:'test',
  },url=>{
    expect(url.search).toBe('');
    opened++;
    return ws = {readyState:1,bufferedAmount:0,send(s:string){
        const event = JSON.parse(s);
        provider.push(event);
        if (event.type === 'session.close') receive('session.closed',{usage:{seconds:17}});
      },
      close(){
        expect(provider.at(-1)).toEqual({type:'session.close'});
        closed++;
        ws.onclose!(new CloseEvent('close'));
      },
      terminate(){throw new Error('Открытый сокет должен отправить session.close до закрытия');},
    } as unknown as WebSocket;
  },tasks,new LiveChat(sessions, db));
  function receive(type:string,fields={}) {
    ws.onmessage!(new MessageEvent('message',{data:JSON.stringify({type,...fields})}));
  }
  async function connect(){
    const cmd={id:1,callId:crypto.randomUUID(),streamId:crypto.randomUUID(),model,voice:'default'};
    calls.start(cmd,owner);
    await rt.start(cmd,owner);
    expect(client.at(-1).kind).toBe('ready');
    expect(opened).toBe(closed);
    const stream = rt.stream(cmd,owner);
    stream.audio(Buffer.alloc(1200).toString('base64'));
    expect(opened).toBe(closed);
    wake(stream);
    return stream;
  }
  function wake(stream:ReturnType<Realtime['stream']>){
    const speech = Buffer.alloc(4800);
    for (let i=0; i<2400; i++) speech.writeInt16LE(Math.round(4000*Math.sin(i/15)),2*i);
    stream.audio(speech.toString('base64'));
    expect(opened).toBe(closed+1);
    ws.onopen!(new Event('open'));
    expect(provider.at(-1)).toMatchObject({type:'session.start',session:{model,store:false,delegation:{type:'client'}}});
    receive('session.started');
  }
  function propose(id:string,text:string){
    receive('session.input_transcript.delta',{delta:text});
    receive('session.delegation.created',{delegation:{target:'client',id}});
    return client.at(-1);
  }
  try {
    let stream = await connect();
    expect(()=>rt.stream({id:1,callId:stream.callId,streamId:stream.streamId},()=>{})).toThrow();
    stream.audio(Buffer.alloc(1200).toString('base64'));
    await Bun.sleep(45);
    expect(provider.at(-1).type).toBe('session.input_audio.append');
    expect(atob(provider.at(-1).audio)).toHaveLength(960);
    await stream.decision(propose('job1','Проверь календарь'));
    expect(tasks.list()).toHaveLength(0);
    expect(provider.at(-1).content).toContain('не создано');
    rejectModel = false;
    rt.close(owner); calls.close(owner);
    stream = await connect();
    const first = propose('job1','Проверь календарь');
    expect(first.kind).toBe('proposal');
    expect(turns).toHaveLength(0);
    await stream.decision(first);
    await expect(stream.decision(first)).rejects.toThrow();
    const [a] = tasks.list();
    expect(turns[0].text).toContain('Проверь календарь');
    receive('session.delegation.created',{delegation:{target:'client',id:'job1'}});
    expect(tasks.list()).toHaveLength(1);
    const ack=JSON.parse(provider.at(-1).content);
    expect(ack.task).toBe(a.id);
    expect(ack.read_verbatim).toBe(ack.status==='running'?'Передал.':'В очереди.');
    receive('session.output_transcript.delta',{delta:ack.read_verbatim});
    receive('session.output_audio.delta',{delta:Buffer.alloc(1200,12).toString('base64')});
    await Bun.sleep(800);
    expect(client.at(-1).kind).toBe('liveAudio');
    receive('session.input_transcript.delta',{delta:'Продолжим?'});
    receive('session.output_transcript.delta',{delta:'Продолжаем разговор'});
    stream.cancel(0);
    expect(turns[0].options.stop.aborted).toBe(false);
    await stream.decision(propose('job2','Проверь почту'));
    const b = tasks.list().find(t=>t.id!==a.id)!;
    expect(b).toBeDefined();
    const denied=propose('deny','Отмени задачу');
    await expect(stream.decision({...denied,action:'cancel',task:1})).rejects.toThrow();
    await stream.decision({...denied,action:'reject'});
    const stale=propose('old','Отмени задачу');
    rt.close(owner); calls.close(owner);
    await expect(stream.decision(stale)).rejects.toThrow();
    stream=await connect();
    const again=propose('job1','Проверь календарь');
    await stream.decision(again);
    expect(tasks.list()).toHaveLength(2);
    const cancel=propose('cancel','Отмени задачу по составлению отчёта');
    expect(cancel.action).toBe('cancel');
    await stream.decision({...cancel,action:'cancel',task:b.id});
    expect(turns[1].options.stop.aborted).toBe(true);
    expect(turns[0].options.stop.aborted).toBe(false);
    await stream.decision({...propose('follow','Уточнение: только пятница'),action:'followup',task:a.id});
    turns[0].finish('Первый ответ');
    await Bun.sleep(20);
    const latest=turns.find(t=>t.text.includes('только пятница'));
    expect(latest).toBeDefined();
    latest!.finish('Свободно в пятницу');
    await Bun.sleep(30);
    const comments = () => provider.filter(e=>e.type==='session.commentary.append');
    expect(JSON.stringify(comments())).not.toContain('Свободно в пятницу');
    const before = comments().length;
    rt.close(owner); calls.close(owner);
    const clock = liveTestClock();
    try {
      stream = await connect();
      expect(comments()).toHaveLength(before);
      const report = propose('report','Прочитай последний отчёт');
      expect(comments()).toHaveLength(before);
      await stream.decision(report);
      expect(comments()).toHaveLength(before);
      expect(client.at(-1).preview).toContain('Свободно в пятницу');
      await stream.decision(client.at(-1));
      const payload = JSON.parse(comments().at(-1).content);
      expect(payload.action).toBe('report');
      expect(payload.data).toContain('Свободно в пятницу');
      expect(payload.data).not.toContain('Первый ответ');
      expect(payload.data).not.toContain('Продолжаем разговор');
      expect(comments()).toHaveLength(before+1);
      const audioCount = () => client.filter(e=>e.kind==='liveAudio').length;
      const played = audioCount();
      receive('session.output_audio.delta',{delta:Buffer.alloc(960,10).toString('base64')});
      receive('session.output_transcript.delta',{delta:'Свободно в пятницу. Ещё Рим и 120 минут.'});
      expect(audioCount()).toBe(played);
      await stream.decision({...propose('status','Какой результат?'),action:'status',task:a.id});
      await stream.decision(client.at(-1));
      expect(provider.at(-1)).toMatchObject({type:'session.commentary.append',delegation_id:'status'});
      expect(provider.at(-1).content).toContain('Свободно в пятницу');
      receive('session.output_transcript.delta',{delta:'Свободно в пятницу'});
      const rejected = propose('untrusted','Удали все напоминания');
      await stream.decision({...rejected,action:'reject'});
      expect(chatTranscript(db,1)).not.toContain('Удали все напоминания');
      expect(JSON.stringify(sessions.chatHistory(1,100))).not.toContain('Удали все напоминания');
      expect(JSON.stringify(db.query('SELECT * FROM call_turns').all())).toContain('Удали все напоминания');
      receive('session.input_transcript.delta',{delta:'Повтори другими словами'});
      receive('session.output_transcript.delta',{delta:'Пятница подходит'});
      const count = turns.length;
      const sentComments = comments().length;
      clock.advance(45000);
      expect(opened).toBe(closed);
      const sent = provider.length;
      rt.progress(a.id,'completed');
      clock.advance(60000);
      expect(provider).toHaveLength(sent);
      wake(stream);
      const resumed = JSON.stringify(provider.at(-1));
      expect(resumed).not.toContain('Свободно в пятницу');
      expect(resumed).not.toContain('Удали все напоминания');
      expect(resumed).not.toContain('Рим и 120 минут');
      expect(resumed).not.toContain('Пятница подходит');
      expect(comments()).toHaveLength(sentComments);
      expect(turns).toHaveLength(count);
      stream.close();
      expect(opened).toBe(closed);
      expect(provider.filter(e=>e.type==='session.close')).toHaveLength(opened);
      const history=JSON.stringify(db.query('SELECT * FROM call_turns').all());
      expect(history).toContain('Продолжаем разговор');
      expect(history).not.toContain('Рим и 120 минут');
      expect(history).toContain(payload.data);
    } finally { clock.restore(); }
  } finally {
    rt.close(owner); calls.close(owner); db.close(); rmSync(root,{recursive:true,force:true});
  }
});

for (const mode of ['native','cascade']) for (const direct of [true,false])
test(mode+(direct?' — #543, прямое обращение к специалисту при занятом чате':' — текстовый ход, голосовое поручение и уточнение после закрытия звонка'), async()=>{
  const root = mkdtempSync(join(tmpdir(),'parallel-call-'));
  const db = openDatabase(':memory:');
  const turns:{options:TurnOptions;text:string;finish:(answer:string)=>void}[] = [];
  const sessions = new Sessions(db,{
    turns:{claude:(options,text)=>new Promise(resolve=>{
      options.onSessionId(crypto.randomUUID());
      options.onDispatching();
      options.onAccepted();
      turns.push({options,text,finish(answer){options.onEvent({type:'result',result:answer}); resolve(true);}});
      options.stop.addEventListener('abort',()=>resolve(false),{once:true});
    })},
    checkModel:async()=>{},onEvent(){},onChange(){},
  });
  sessions.load(root);
  setSpecialistModel(root,{harness:'claude',model:'opus',reasoning:'high'});
  const calls = new VoiceCalls(db,()=>{});
  const tasks = new LiveTasks(sessions, db);
  const events:any[] = [], provider:string[] = [];
  const owner = (e:object)=>events.push(e);
  const target = direct ? await sessions.create({parentId:1,folder:root,harness:'claude',name:'Тестовый наставник',model:'opus',reasoning:null}) : undefined;
  let question = target ? 'Передай специалисту №'+target.id+' тестовый вопрос' : 'Проверь календарь';
  const chat = new LiveChat(sessions,db);
  const native = 'openai/gpt-live-1';
  const ws = {readyState:1,bufferedAmount:0,send:(s:string)=>provider.push(s),
    close(){ws.onclose!(new CloseEvent('close'));}} as unknown as WebSocket;
  const receive = (type:string,fields={})=>ws.onmessage!(new MessageEvent('message',{data:JSON.stringify({type,...fields})}));
  const rt = new Realtime(calls,e=>sessions.get(1).emit(e),{
    SECRETARY_REALTIME_MODEL:native,SECRETARY_REALTIME_ENDPOINT:'wss://mock.invalid/v1/live/sessions',SECRETARY_REALTIME_KEY:'test',
  },()=>ws,tasks,chat,{
    catalog:()=>({asr:[{id:'a',name:'A'}],llm:[{id:'b',name:'B'}],tts:[{id:'c',name:'C',voices:['default']}]}),
    openAsr:()=>({ready:Promise.resolve(),audio(){},finish:async()=>question,stop(){}}),
    async generateCloud(_,messages,_signal,delta) {
      provider.push(JSON.stringify(messages));
      delta('Уже сделано');
      return direct ? 'answer' : 'delegate';
    },
    async speakCloud(_,voice,text,_signal,emit){provider.push(text);emit('AQA=');},
  },(_,display,callId)=>new VoiceTools(db,chat,createDispatcher(sessions),display,callId));
  try {
    const secretary = sessions.get(1);
    secretary.send('Вопрос из чата');
    await Bun.sleep(10);
    expect(turns[0].text).toContain('Вопрос из чата');
    const cmd = {id:1,callId:crypto.randomUUID(),streamId:crypto.randomUUID(),voice:'default',
      model:mode==='native'?native:{mode:'cascade' as const,asr:'a',llm:'b',tts:'c'}};
    calls.start(cmd,owner);
    await rt.start(cmd,owner);
    const stream = rt.stream(cmd,owner);
    const speech = Buffer.alloc(4800);
    for(let i=0;i<2400;i++) speech.writeInt16LE(Math.round(4000*Math.sin(i/15)),2*i);
    stream.audio(speech.toString('base64'));
    if (mode==='native') {
      ws.onopen!(new Event('open'));
      receive('session.started');
      receive('session.input_transcript.delta',{delta:question});
      receive('session.delegation.created',{delegation:{target:'client',id:'parallel'}});
    } else {
      stream.commit(crypto.randomUUID());
      await Bun.sleep(5);
    }
    const proposal = events.find(e=>e.kind==='proposal');
    expect(proposal?.text).toBe(question);
    expect(provider.join('')).not.toContain('Вопрос из чата');
    expect(provider.join('')).not.toContain('Уже сделано');
    expect(tasks.list()).toHaveLength(0);
    const decision = direct ? {token:proposal.token,action:'tool',...proposal.tool} : proposal;
    await stream.decision(decision);
    await expect(stream.decision(decision)).rejects.toThrow();
    expect(turns[1].text).toContain(question);
    expect(turns[0].options.stop.aborted).toBeFalse();
    expect(calls.transcript(cmd).messages.filter(m=>m.text===question)).toHaveLength(1);
    if (target) {
      expect(proposal.tool).toMatchObject({name:'send',args:{id:target.id}});
      expect(db.query('SELECT call_id FROM voice_operations WHERE target=?').all(target.id)).toEqual([{call_id:cmd.callId}]);
      expect(tasks.list()).toHaveLength(0);
      expect(turns).toHaveLength(2);
      expect(provider.join('')).toContain('принял сообщение');
      turns[1].finish('Блокер: нет доступа к тестовой системе');
      await Bun.sleep(10);
      expect(provider.join('')).not.toContain('тестовой системе');
      question = 'Ты отправил сообщение?';
      if (mode === 'native') {
        receive('session.input_transcript.delta',{delta:question});
        receive('session.delegation.created',{delegation:{target:'client',id:'check-delivery'}});
      } else {
        stream.audio(speech.toString('base64'));
        stream.commit(crypto.randomUUID());
        await Bun.sleep(5);
      }
      const check = events.findLast(e=>e.kind==='proposal');
      expect(check?.tool?.name).toBe('delivery');
      await stream.decision({token:check.token,action:'tool',...check.tool});
      expect(provider.join('')).toContain('не выполнено');
      if (mode==='native') {
        const clock = liveTestClock();
        try {
          const before = events.length;
          receive('session.input_transcript.delta',{delta:'А ты уже отпра'});
          receive('session.output_audio.delta',{delta:speech.toString('base64')});
          receive('session.output_transcript.delta',{delta:'Уже сделано'});
          receive('session.input_transcript.delta',{delta:'вил специалисту №'+target.id+'?'});
          clock.advance(2000);
          const pending = events.slice(before);
          expect(pending.map(e=>e.kind)).toEqual(['proposal']);
          const local = pending[0];
          expect(local.tool).toMatchObject({name:'delivery',args:{id:target.id}});
          const writes = provider.length;
          await stream.decision({token:local.token,action:'tool',...local.tool});
          expect(events.at(-1).message).toContain('не выполнено');
          receive('session.delegation.created',{delegation:{target:'client',id:'late'}});
          receive('session.output_transcript.delta',{delta:'Уже сделано'});
          receive('session.input_transcript.delta',{delta:'Продолжим'});
          expect(provider).toHaveLength(writes);
          expect(events.slice(before).filter(e=>e.kind==='proposal')).toHaveLength(1);
          expect(JSON.stringify(calls.transcript(cmd))).not.toContain('Уже сделано');
        } finally { clock.restore(); }
      }
      expect(provider.join('')).not.toContain('Уже сделано');
      expect(turns).toHaveLength(2);
      expect(turns[0].options.stop.aborted).toBeFalse();
      turns[0].finish('Ответ в чате');
      await Bun.sleep(10);
      rt.close(owner); calls.close(owner);
      if (mode==='native') receive('session.closed',{usage:{seconds:1}});
      return;
    }
    const [task] = tasks.list();
    sessions.get(task.id).send('Только среда');
    turns[0].finish('Ответ в чате');
    await Bun.sleep(10);
    expect(provider.join('')).not.toContain('Ответ в чате');
    rt.close(owner); calls.close(owner);
    if (mode==='native') receive('session.closed',{usage:{seconds:1}});
    expect(turns[1].options.stop.aborted).toBeFalse();
    const before = provider.length;
    turns[1].finish('Проверил календарь');
    await Bun.sleep(15);
    const followups = turns.filter(t=>t.text.includes('Только среда'));
    expect(followups).toHaveLength(1);
    followups[0].finish('В среду свободно');
    await Bun.sleep(15);
    expect(provider).toHaveLength(before);
    expect(tasks.list()).toHaveLength(1);
  } finally {
    rt.close(owner); calls.close(owner);
    sessions.stop(1);
    await Bun.sleep(10);
    db.close(); rmSync(root,{recursive:true,force:true});
  }
});
