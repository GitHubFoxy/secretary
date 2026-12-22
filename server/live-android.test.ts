import {LiveBridge} from './live-bridge';
import {expect, test} from 'bun:test';
import {AndroidActions} from './android';
import {VoiceCalls} from './calls';
import {openDatabase} from './database';
import {LiveChat} from './live-chat';
import {LiveTasks} from './live-tasks';
import {createDispatcher} from './mcp';
import {Realtime} from './realtime';
import {Sessions} from './sessions';
import {VoiceTools} from './voice-tools';

function fixture() {
  const db = openDatabase(':memory:');
  const sessions = new Sessions(db, {
    turns:{claude:async()=>{ throw new Error('unexpected harness'); }},
    checkModel:async()=>{}, onChange(){}, onEvent(){},
  });
  sessions.load('/tmp');
  const android = new AndroidActions();
  const foreign:object[] = [];
  const other = (event:object)=>{ foreign.push(event); };
  android.register(other,['telegram','youtube']);
  return {db,sessions,android,foreign,other};
}

test('internal без устройства не выбирает единственный чужой телефон', async()=>{
  const {db,sessions,android,foreign} = fixture();
  try {
    const local = createDispatcher(sessions,{android});
    await expect(local.execute('android_action',{action:'capabilities'})).rejects.toThrow('Нет устройства звонка');
    await expect(local.execute('android_action',{action:'open',target:'telegram'})).rejects.toThrow();
    expect(foreign).toEqual([]);
  } finally {db.close();}
});

for (const mode of ['native','cascade']) test(mode+' → после смены регистрации на том же сокете действует только новое подтверждение', async()=>{
  const {db,sessions,android,foreign,other} = fixture();
  const chat = new LiveChat(sessions,db);
  const calls = new VoiceCalls(db,()=>{});
  const events:any[] = [], provider:string[] = [];
  const owner = (e:object)=>{events.push(e);};
  android.register(owner,['telegram','youtube']);
  const ws = {readyState:1,bufferedAmount:0,send:(s:string)=>provider.push(s),
    close(){ws.onclose!(new CloseEvent('close'));}} as unknown as WebSocket;
  const receive = (type:string,fields={})=>ws.onmessage!(new MessageEvent('message',{data:JSON.stringify({type,...fields})}));
  const native = 'openai/gpt-live-1';
  const final = Promise.withResolvers<string>();
  let generations = 0;
  const rt = new Realtime(calls,()=>{},{
    SECRETARY_REALTIME_MODEL:native,SECRETARY_REALTIME_ENDPOINT:'wss://mock.invalid/v1/live/sessions',SECRETARY_REALTIME_KEY:'test',
  },()=>ws,new LiveTasks(sessions,db),chat,{
    catalog:()=>({asr:[{id:'a',name:'A'}],llm:[{id:'b',name:'B'}],tts:[{id:'c',name:'C',voices:['default']}]}),
    openAsr:()=>({ready:Promise.resolve(),audio(){},finish:()=>final.promise,stop(){}}),
    async generateCloud(){generations++;return 'answer';},
    async speakCloud(_,voice,text,_signal,emit){provider.push(text);emit('AQA=');},
  },(device,display)=>new VoiceTools(db,chat,createDispatcher(sessions,{android,device}),display));
  const cmd = {id:1,callId:crypto.randomUUID(),streamId:crypto.randomUUID(),voice:'default',
    model:mode==='native'?native:{mode:'cascade' as const,asr:'a',llm:'b',tts:'c'}};
  const text = 'Свайп вверх в Telegram.';
  const id = crypto.randomUUID();
  const proposals = ()=>events.filter(e=>e.kind==='proposal');
  const actions = ()=>events.filter(e=>e.type==='android_action');
  try {
    calls.start(cmd,owner);
    await rt.start(cmd,owner);
    const stream = rt.stream(cmd,owner);
    const pcm = Buffer.alloc(4800);
    for(let i=0;i<2400;i++) pcm.writeInt16LE(Math.round(4000*Math.sin(i/15)),2*i);
    stream.audio(pcm.toString('base64'));
    if (mode==='native') {
      ws.onopen!(new Event('open'));
      receive('session.started');
      receive('session.input_transcript.delta',{delta:'Свайп вверх '});
      receive('session.input_transcript.delta',{delta:'в Telegram.'});
      expect(proposals()).toEqual([]);
      receive('session.delegation.created',{delegation:{id,target:'client'}});
      receive('session.delegation.created',{delegation:{id,target:'client'}});
    } else {
      stream.commit(id);
      stream.commit(id);
      await Bun.sleep(0);
      expect(proposals()).toEqual([]);
      final.resolve(text);
      await Bun.sleep(0);
    }
    expect(generations).toBe(0);
    expect(proposals()).toHaveLength(1);
    const {token,tool} = proposals()[0];
    const args = {action:'swipe_up',target:'telegram'};
    expect(tool).toEqual({name:'android_action',args});
    const previous = (await android.run({action:'capabilities'},owner) as any).registration;
    expect(previous).toBeString();
    android.remove(owner);
    android.register(owner,['telegram','youtube']);
    const current = (await android.run({action:'capabilities'},owner) as any).registration;
    expect(current).toBeString();
    expect(current).not.toBe(previous);
    const stale = {token,action:'tool' as const,name:'android_action',args};
    await expect(stream.decision({...stale,args:{...args,registration:current}})).rejects.toThrow();
    const forged = {...stale,registration:current};
    const rejected = stream.decision(forged);
    expect(actions()).toHaveLength(0);
    await rejected;
    expect(events.some(e=>e.kind==='task' && e.message.includes('Действие не выполнялось'))).toBe(true);
    await expect(stream.decision(stale)).rejects.toThrow();
    expect(actions()).toHaveLength(0);

    const next = crypto.randomUUID();
    if (mode==='native') {
      receive('session.input_transcript.delta',{delta:text});
      receive('session.delegation.created',{delegation:{id:next,target:'client'}});
    } else {
      stream.audio(pcm.toString('base64'));
      stream.commit(next);
      await Bun.sleep(0);
    }
    expect(proposals()).toHaveLength(2);
    expect(generations).toBe(0);
    const fresh = proposals()[1];
    expect(fresh.token).not.toBe(token);
    expect(fresh.tool).toEqual(tool);
    const decision = {...stale,token:fresh.token};
    expect(()=>rt.stream(cmd,other)).toThrow();
    for (const change of [{target:'youtube'},{action:'scroll_down'},{device:'other'}])
      await expect(stream.decision({...decision,args:{...args,...change}})).rejects.toThrow();
    await expect(stream.decision({...decision,name:'list',args:{}})).rejects.toThrow();
    expect(actions()).toEqual([]);
    const done = stream.decision(decision);
    await expect(stream.decision(decision)).rejects.toThrow();
    expect(actions()).toHaveLength(1);
    expect(actions()[0]).toMatchObject(args);
    android.reply(other,actions()[0].id,'blocked');
    android.reply(owner,actions()[0].id,'verified');
    await done;
    expect(events.some(e=>e.kind==='task' && e.message.includes('подтверждено'))).toBe(true);
    expect(events.find(e=>e.kind==='toolResult')?.notice).toContain('подтверждено');
    await expect(stream.decision(decision)).rejects.toThrow();
    expect(actions()).toHaveLength(1);
    expect(foreign).toEqual([]);
    expect(provider.join('')).not.toContain('elapsedMs');
    for (const registration of [previous,current]) {
      expect(JSON.stringify(events)).not.toContain(registration);
      expect(provider.join('')).not.toContain(registration);
    }
  } finally {rt.close(owner); calls.close(owner); db.close();}
});

test('продолжение речи отменяет карточку, новый запрос не наследует действие',async()=>{
  const {db,sessions,android} = fixture();
  const events:any[] = [];
  const device = (e:object)=>{events.push(e);};
  android.register(device,['telegram']);
  const chat = new LiveChat(sessions,db);
  const tools = new VoiceTools(db,chat,createDispatcher(sessions,{android,device}),()=>{});
  const bridge = new LiveBridge(new LiveTasks(sessions,db),()=>{},device,()=>{},chat,tools);
  try {
    bridge.receive({type:'session.input_transcript.delta',delta:'Открой Telegram'});
    bridge.receive({type:'session.delegation.created',delegation:{target:'client',id:'native'}});
    const {token,tool} = events.at(-1);
    expect(tool.args).toEqual({action:'open',target:'telegram'});
    bridge.receive({type:'session.input_transcript.delta',delta:' только завтра'});
    expect(events.at(-1)).toEqual({kind:'dismiss',token});
    await expect(bridge.decide({token,action:'tool',...tool})).rejects.toThrow();
    bridge.offerRequest('next','Покажи заметки');
    const next = events.at(-1);
    expect(next.tools.some((t:any)=>t.name==='android_action')).toBe(false);
    await expect(bridge.decide({token:next.token,action:'tool',...tool})).rejects.toThrow();
    await bridge.decide({token:next.token,action:'reject',text:'',task:0});
    expect(events.some(e=>e.type==='android_action')).toBe(false);
  } finally {bridge.close();db.close();}
});

test('без подтверждённого результата повтор исключён и устройство не меняется',async()=>{
  const {db,sessions,android,foreign} = fixture();
  const sent:any[] = [];
  const device = (e:object)=>{sent.push(e);};
  const chat = new LiveChat(sessions,db);
  const tools = new VoiceTools(db,chat,createDispatcher(sessions,{android,device}),()=>{});
  try {
    const {name,args} = tools.suggest('Прокрути вниз в YouTube')!;
    await expect(tools.execute('invalid',name,{...args,action:'tap'})).rejects.toThrow();
    await expect(tools.execute('missing',name,{action:'open'})).rejects.toThrow();
    const absent = tools.androidRegistration;
    android.register(device,['youtube']);
    expect(await tools.execute('absent',name,args,undefined,absent)).toContain('Действие не выполнялось');
    expect(sent).toHaveLength(0);
    const registration = tools.androidRegistration;
    const first = tools.execute('repeat',name,args,undefined,registration);
    expect(sent[0]).toMatchObject({action:'scroll_down',target:'youtube'});
    android.remove(device);
    expect(await first).toContain('неизвестен');
    expect(await tools.execute('new',name,args,undefined,registration)).toContain('Действие не выполнялось');
    android.register(device,['youtube']);
    expect(await tools.execute('repeat',name,args)).toContain('Повтор исключён');
    expect(sent).toHaveLength(1);
    expect(foreign).toEqual([]);
  } finally {db.close();}
});

test('поздняя квитанция Android сохраняется без показа в новом звонке', async()=>{
  const {db,sessions,android,foreign,other} = fixture();
  try {
    const display:string[] = [];
    const tools = new VoiceTools(db,new LiveChat(sessions,db),
      createDispatcher(sessions,{android,device:other}), text=>display.push(text));
    let active = true;
    const pending = tools.execute(crypto.randomUUID(),'android_action',
      {target:'telegram',action:'open'},()=>active,tools.androidRegistration);
    await Bun.sleep(0);
    expect(foreign).toHaveLength(1);
    active = false;
    android.reply(other,(foreign[0] as {id:string}).id,'verified');
    await pending;
    expect(db.query('SELECT status FROM voice_operations').get()).toEqual({status:'succeeded'});
    expect(display).toEqual([]);
  } finally {db.close();}
});
