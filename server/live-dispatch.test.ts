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
    receive('session.output_transcript.delta',{delta:'Продолжаем разговор'});
    receive('session.output_audio.delta',{delta:Buffer.alloc(1200).toString('base64')});
    expect(client.at(-1).kind).toBe('liveAudio');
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
