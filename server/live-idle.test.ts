import { dictationChat } from './test-fixtures/dictation';
import {liveTestClock} from './test-fixtures/live-test-clock';
import {expect, test} from 'bun:test';
import {Realtime} from './realtime';
import type {VoiceCalls} from './calls';
import type {LiveTasks} from './live-tasks';

const silence = Buffer.alloc(1200).toString('base64');
const pcm = Buffer.alloc(1200);
for (let i=0; i<600; i++) pcm.writeInt16LE(Math.round(4000*Math.sin(i/15)),2*i);
const voice = pcm.toString('base64');

class Socket {
  readyState = 0;
  bufferedAmount = 0;
  sent:any[] = [];
  onopen!:()=>void;
  onclose!:()=>void;
  onmessage!:(event:{data:string})=>void;
  send(data:string) { this.sent.push(JSON.parse(data)); }
  acknowledge(seconds=15) {
    expect(this.readyState).toBe(1);
    expect(this.sent.at(-1)).toEqual({type:'session.close'});
    this.receive('session.closed',{usage:{seconds}});
  }
  forced = false;
  terminate() { this.forced = true; this.readyState = 3; this.onclose(); }
  close() { this.readyState = 3; this.onclose(); }
  receive(type:string, fields = {}) { this.onmessage({data:JSON.stringify({type,...fields})}); }
  start() { if (this.readyState === 0) this.readyState = 1; this.onopen(); this.receive('session.started'); }
}

async function fixture(chat?:import('./live-chat').LiveChat, tools?:ConstructorParameters<typeof Realtime>[7]) {
  const events:any[] = [], sockets:Socket[] = [], runs:string[] = [];
  const send = (e:object)=>events.push(e);
  const model = 'gpt-live-1';
  const cmd = {id:1,callId:crypto.randomUUID(),streamId:crypto.randomUUID(),model,voice:'default'};
  const call = {turnIds:new Set<string>()};
  const rt = new Realtime({requireActive(){return call;}} as unknown as VoiceCalls,()=>{},{
    SECRETARY_REALTIME_MODEL:model,SECRETARY_REALTIME_ENDPOINT:'wss://mock.invalid',SECRETARY_REALTIME_KEY:'test',
  },()=>{
    const socket = new Socket();
    sockets.push(socket);
    return socket as unknown as WebSocket;
  },{
    list:()=>chat ? [] : [{id:1,name:'task'}],
    run(action:string) { runs.push(action); return {task:1,status:'running'}; },
  } as unknown as LiveTasks,chat,undefined,tools);
  await rt.start(cmd,send);
  const stream = rt.stream(cmd,send);
  const speak = ()=>{ stream.audio(voice); stream.audio(voice); };
  return {cmd,rt,send,events,sockets,runs,stream,speak};
}

function scenario(name:string, run:(f:Awaited<ReturnType<typeof fixture>>,advance:(ms:number)=>void)=>Promise<void>) {
  test(name,async()=>{
    const {advance,restore} = liveTestClock();
    try { await run(await fixture(),advance); }
    finally { restore(); }
  });
}

scenario('ready без сети, предбуфер, mute, нулевой выход и повторное пробуждение',async(f,advance)=>{
  const {events,sockets,stream,speak,rt,send} = f;
  expect(events[0].kind).toBe('ready');
  stream.audio(silence);
  advance(60000);
  expect(sockets).toHaveLength(0);
  stream.audio(silence);
  speak();
  speak();
  expect(sockets).toHaveLength(1);
  const [first] = sockets;
  first.start();
  advance(60);
  const frames = first.sent.slice(1).map(e=>Buffer.from(e.audio,'base64'));
  expect(Buffer.concat(frames).subarray(0,2400)).toEqual(Buffer.concat([Buffer.alloc(1200),pcm]));
  advance(14939);
  first.receive('session.output_audio.delta',{delta:silence});
  expect(first.readyState).toBe(1);
  advance(1);
  first.acknowledge();
  expect(first.readyState).toBe(3);
  const count = first.sent.length;
  rt.progress(1,'completed');
  advance(60000);
  expect(first.sent).toHaveLength(count);
  expect(sockets).toHaveLength(1);
  speak();
  const second = sockets[1];
  second.start();
  first.onclose();
  first.onopen();
  first.receive('error');
  expect(first.sent).toHaveLength(count);
  expect(events.filter(e=>e.kind==='ready')).toHaveLength(1);
  expect(second.readyState).toBe(1);
  rt.close(send);
  second.acknowledge();
  expect(second.readyState).toBe(3);
});

scenario('ожидание ответа 45 с, активная речь продлевает соединение, контекст остаётся в звонке',async({speak,sockets},advance)=>{
  speak();
  const [ws] = sockets;
  ws.start();
  ws.receive('session.input_transcript.delta',{delta:'Как погода?'});
  advance(44999);
  expect(ws.readyState).toBe(1);
  ws.receive('session.output_transcript.delta',{delta:'Сегодня тепло'});
  for (let i=0;i<4;i++) {
    advance(14000);
    ws.receive('session.output_audio.delta',{delta:voice});
    expect(ws.readyState).toBe(1);
  }
  advance(15000);
  ws.acknowledge();
  expect(ws.readyState).toBe(3);
  speak();
  sockets[1].start();
  const instructions = sockets[1].sent[0].session.instructions;
  expect(instructions).toContain('Как погода?');
  expect(instructions).toContain('Сегодня тепло');
});

scenario('подтверждение и дедуп переживают паузу без ответа в чужой сокет',async({speak,sockets,events,stream,runs},advance)=>{
  speak();
  const [ws] = sockets;
  ws.start();
  const delegation = {id:'job',target:'client'};
  ws.receive('session.input_transcript.delta',{delta:'Проверь календарь'});
  ws.receive('session.delegation.created',{delegation});
  const proposal = events.at(-1);
  advance(14999);
  expect(ws.readyState).toBe(1);
  advance(1);
  expect(ws.sent.at(-1)).toEqual({type:'session.close'});
  ws.acknowledge();
  expect(ws.readyState).toBe(3);
  speak();
  const next = sockets[1];
  next.start();
  expect(JSON.stringify(next.sent)).not.toContain('Проверь календарь');
  await stream.decision(proposal);
  expect(runs).toEqual(['start']);
  expect(next.sent).toHaveLength(1);
  next.receive('session.input_transcript.delta',{delta:'Ещё раз'});
  next.receive('session.delegation.created',{delegation});
  expect(events.filter(e=>e.kind==='proposal')).toHaveLength(1);
  await expect(stream.decision(proposal)).rejects.toThrow();
});

scenario('таймаут handshake завершает поток, поздний open ничего не отправляет',async({speak,sockets,events},advance)=>{
  speak();
  advance(15000);
  sockets[0].onopen();
  expect(sockets[0].readyState).toBe(3);
  expect(events.at(-1)).toMatchObject({kind:'error',closed:true});
});

scenario('микрофон продлевает звонок, тишина и постоянное смещение его не будят',async({stream,speak,sockets},advance)=>{
  stream.audio(Buffer.alloc(4800,12).toString('base64'));
  stream.audio(voice);
  advance(1000);
  stream.audio(voice);
  expect(sockets).toHaveLength(0);
  speak();
  const [ws] = sockets;
  ws.start();
  for (let i=0;i<5;i++) {
    advance(14000);
    speak();
    expect(ws.readyState).toBe(1);
  }
  advance(14999);
  stream.audio(silence);
  advance(1);
  ws.acknowledge();
  expect(ws.readyState).toBe(3);
});

scenario('переполнение трёхсекундного буфера при подключении закрывает сокет',async({stream,speak,sockets,events},advance)=>{
  speak();
  const packet = Buffer.alloc(48000).toString('base64');
  for (let i=0;i<3;i++) {
    advance(1000);
    stream.audio(packet);
  }
  expect(sockets).toHaveLength(1);
  expect(sockets[0].readyState).toBe(3);
  expect(events.at(-1)).toMatchObject({kind:'error',closed:true});
});

scenario('потеря клиентского WS во время подключения отменяет handshake',async({rt,send,speak,sockets,events},advance)=>{
  speak();
  rt.close(send);
  sockets[0].start();
  advance(60000);
  expect(sockets[0].readyState).toBe(3);
  expect(sockets[0].sent).toHaveLength(0);
  expect(events.map(e=>e.kind)).toEqual(['ready']);
});

scenario('ошибка провайдера останавливает аудио и исключает повторное подключение',async({speak,sockets,events},advance)=>{
  speak();
  const [ws] = sockets;
  ws.start();
  ws.receive('error');
  ws.acknowledge();
  expect(ws.readyState).toBe(3);
  const count = ws.sent.length;
  advance(60000);
  expect(ws.sent).toHaveLength(count);
  expect(()=>speak()).toThrow();
  expect(sockets).toHaveLength(1);
  expect(events.map(e=>e.kind)).toEqual(['ready','error']);
});

scenario('истечение карточки не будит канал и не отправляет команду повторно',async({speak,sockets,events,runs,stream},advance)=>{
  speak();
  const [ws] = sockets;
  ws.start();
  ws.receive('session.input_transcript.delta',{delta:'Проверь почту'});
  ws.receive('session.delegation.created',{delegation:{id:'mail',target:'client'}});
  const proposal = events.at(-1);
  ws.receive('session.output_transcript.delta',{delta:'Жду решения'});
  advance(15000);
  expect(ws.sent.at(-1)).toEqual({type:'session.close'});
  const count = ws.sent.length;
  advance(45000);
  expect(events.at(-1)).toMatchObject({kind:'dismiss',token:proposal.token});
  expect(sockets).toHaveLength(1);
  expect(ws.sent).toHaveLength(count);
  await expect(stream.decision(proposal)).rejects.toThrow();
  speak();
  sockets[1].start();
  expect(JSON.stringify(sockets[1].sent)).not.toContain('Проверь почту');
  expect(runs).toHaveLength(0);
});

scenario('во время закрытия только итоговый usage освобождает канал, речь сохраняется',async({rt,speak,sockets,events},advance)=>{
  speak();
  const [ws] = sockets;
  ws.start();
  ws.receive('session.usage',{usage:{seconds:10}});
  advance(15000);
  const sent = ws.sent.length;
  expect(ws.sent.at(-1)).toEqual({type:'session.close'});
  speak();
  speak();
  ws.receive('session.output_audio.delta',{delta:voice});
  ws.receive('session.closed',{usage:{seconds:-1}});
  ws.receive('session.closed');
  advance(4999);
  expect(events.map(e=>e.kind)).toEqual(['ready']);
  expect(ws.sent).toHaveLength(sent);
  expect(sockets).toHaveLength(1);
  ws.acknowledge(16.5);
  expect(rt.lastLiveUsageSeconds).toBe(16.5);
  expect(ws.readyState).toBe(3);
  expect(sockets).toHaveLength(2);
  sockets[1].start();
  advance(60);
  expect(Buffer.from(sockets[1].sent[1].audio,'base64')).toEqual(pcm.subarray(0,960));
  ws.receive('session.closed',{usage:{seconds:99}});
  expect(rt.lastLiveUsageSeconds).toBe(16.5);
  expect(sockets[1].readyState).toBe(1);
});

scenario('новый звонок получает ready, но ждёт принудительного закрытия старого WS ровно 5 с',async({rt,cmd,send,sockets,speak,events},advance)=>{
  speak();
  const [ws] = sockets;
  ws.start();
  advance(15000);
  rt.close(send);
  rt.close(send);
  const next = {...cmd,callId:crypto.randomUUID(),streamId:crypto.randomUUID()};
  await rt.start(next,send);
  expect(events.at(-1)).toMatchObject({kind:'ready',callId:next.callId});
  const stream = rt.stream(next,send);
  stream.audio(voice);
  stream.audio(voice);
  advance(4999);
  expect(ws.readyState).toBe(1);
  expect(sockets).toHaveLength(1);
  advance(1);
  expect(ws.readyState).toBe(3);
  expect(ws.forced).toBe(true);
  expect(ws.sent.filter(e=>e.type==='session.close')).toHaveLength(1);
  expect(sockets).toHaveLength(2);
  ws.receive('session.closed',{usage:{seconds:99}});
  expect(rt.lastLiveUsageSeconds).toBeUndefined();
});

scenario('после usage ждём закрытия транспорта, дедлайн не сдвигается',async({rt,speak,sockets},advance)=>{
  speak();
  const [ws] = sockets;
  ws.start();
  ws.close = ()=>{ ws.readyState = 2; };
  advance(15000);
  speak();
  for (let i=0;i<4;i++) {
    advance(1000);
    for (let j=0;j<20;j++) speak();
  }
  ws.acknowledge(0);
  ws.receive('session.closed',{usage:{seconds:81}});
  expect(rt.lastLiveUsageSeconds).toBe(0);
  expect(ws.readyState).toBe(2);
  advance(999);
  expect(sockets).toHaveLength(1);
  advance(1);
  expect(ws.forced).toBe(true);
  expect(sockets).toHaveLength(2);
  sockets[1].start();
  advance(20);
  expect(sockets[1].sent.at(-1).type).toBe('session.input_audio.append');
});

scenario('отмена ожидающего звонка не открывает сокет после позднего подтверждения',async({rt,send,sockets,speak},advance)=>{
  speak();
  const [ws] = sockets;
  ws.start();
  advance(15000);
  speak();
  rt.close(send);
  ws.acknowledge();
  advance(60000);
  expect(ws.forced).toBe(false);
  expect(sockets).toHaveLength(1);
  expect(ws.sent.filter(e=>e.type==='session.close')).toHaveLength(1);
});

scenario('шум без распознанной речи ограничен суммарно даже при повторных пробуждениях',async({speak,sockets,events},advance)=>{
  for (let i=0;i<2;i++) {
    speak();
    sockets[i].start();
    advance(15000);
    sockets[i].acknowledge();
  }
  speak();
  const ws = sockets[2];
  ws.start();
  for(let i=0;i<6;i++) { speak(); advance(10000); }
  ws.acknowledge(60);
  expect(events.at(-1)).toMatchObject({kind:'error',closed:true});
});

scenario('самостоятельное закрытие провайдером сохраняет итог без встречного session.close',async({rt,speak,sockets,events})=>{
  speak();
  const [ws] = sockets;
  ws.start();
  ws.receive('session.closed',{usage:{seconds:0}});
  expect(rt.lastLiveUsageSeconds).toBe(0);
  expect(ws.sent.filter(e=>e.type==='session.close')).toHaveLength(0);
  expect(ws.readyState).toBe(3);
  expect(events.at(-1)).toMatchObject({kind:'error',closed:true});
});

for (const split of [false,true]) test('Native передаёт диктовку только после подтверждения, две реплики='+split,async()=>{
  const clock = liveTestClock();
  const target = dictationChat();
  const f = await fixture(target.chat);
  try {
    f.speak();
    const [ws] = f.sockets;
    ws.start();
    const say = (delta:string)=>ws.receive('session.input_transcript.delta',{delta});
    const delegate = (id:string)=>ws.receive('session.delegation.created',{delegation:{id,target:'client'}});
    say('Передай в');
    say(split ? ' чат.' : ' чат: ');
    if (split) {
      delegate('prefix');
      expect(f.events.some(e=>e.kind==='proposal')).toBe(false);
    }
    say('При');
    say('вет!');
    if (split) clock.advance(2100);
    else delegate('body');
    delegate('body');
    const proposals = f.events.filter(e=>e.kind==='proposal');
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({action:'secretary',text:'Привет!'});
    expect(target.sent).toEqual([]);
    const decision = {...proposals[0],thread:1};
    await f.stream.decision(decision);
    await expect(f.stream.decision(decision)).rejects.toThrow();
    await Bun.sleep(0);
    expect(target.sent).toEqual(['Привет!']);
    expect(f.runs).toEqual([]);
  } finally { f.rt.close(f.send); target.close(); clock.restore(); }
});

test('повторный старт Native с теми же идентификаторами не принимает display старого потока',async()=>{
  const displays:((value:string)=>void)[] = [];
  const {rt,cmd,send,events} = await fixture(undefined,(_,display)=>{
    displays.push(display);
    return {} as import('./voice-tools').VoiceTools;
  });
  try {
    rt.close(send);
    await rt.start(cmd,send);
    displays[0]('private');
    displays[1]('current');
    expect(events.filter(e=>e.kind==='toolResult').map(e=>e.value)).toEqual(['current']);
  } finally { rt.close(send); }
});

test('Native #543: ложный ответ не продлевает соединение и не переходит в следующий сокет',async()=>{
  const clock = liveTestClock();
  const f = await fixture(undefined,()=>({
    schemas:()=>[], suggest:()=>({name:'delivery',args:{}}),
  } as unknown as import('./voice-tools').VoiceTools));
  try {
    f.speak();
    const [ws] = f.sockets;
    ws.start();
    ws.receive('session.input_transcript.delta',{delta:'Ты отправил?'});
    clock.advance(2000);
    const proposal = f.events.at(-1);
    expect(proposal).toMatchObject({kind:'proposal',tool:{name:'delivery'}});
    clock.advance(14000);
    ws.receive('session.output_audio.delta',{delta:voice});
    ws.receive('session.output_transcript.delta',{delta:'Уже отправил'});
    clock.advance(1000);
    ws.acknowledge();
    expect(f.events.at(-1)).toMatchObject({kind:'dismiss',token:proposal.token});
    await expect(f.stream.decision({token:proposal.token,action:'tool',...proposal.tool})).rejects.toThrow();
    f.speak();
    f.sockets[1].start();
    expect(JSON.stringify(f.sockets[1].sent)).not.toContain('Уже отправил');
    f.sockets[1].receive('session.output_audio.delta',{delta:voice});
    expect(f.events.filter(e=>e.kind==='liveAudio')).toHaveLength(1);
  } finally { f.rt.close(f.send); clock.restore(); }
});
