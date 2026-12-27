import { chatTranscript } from './chat';
import { expect, test } from 'bun:test';
import { VoiceCalls } from './calls';
import { openDatabase, writeEvent } from './database';
import { Realtime } from './realtime';

const env = {SECRETARY_REALTIME_ENDPOINT:'wss://mock.invalid/v1/realtime', SECRETARY_REALTIME_KEY:'fixture', SECRETARY_REALTIME_MODEL:'gpt-realtime'};
const audio = Buffer.alloc(4800).toString('base64');

function fixture(settings = env, cloud?:import('./cascade').Providers) {
  const db = openDatabase(':memory:');
  const calls = new VoiceCalls(db, () => {});
  const events: any[] = [];
  const send = (event: object) => { events.push(event); };
  const sent: any[] = [];
  const ws = {
    readyState:1, bufferedAmount:0,
    send(data:string) { sent.push(JSON.parse(data)); },
    close() { this.readyState = 3; },
  } as unknown as WebSocket;
  const receive = (type:string, fields = {}) => ws.onmessage!(new MessageEvent('message', {data:JSON.stringify({type, ...fields})}));
  let connections = 0;
  const rt = new Realtime(calls, event => writeEvent(db, 1, event), settings, url => {
    connections++;
    expect(url.searchParams.get('model')).toBe('gpt-realtime');
    return ws;
  }, cloud ? {list:()=>[]} as unknown as import('./live-tasks').LiveTasks : undefined, undefined, cloud);
  const cmd = {id:1, callId:crypto.randomUUID(), streamId:crypto.randomUUID(), model:'gpt-realtime', voice:'marin'};
  calls.start(cmd, send);
  return {connections:() => connections, db, calls, events, send, sent, ws, receive, rt, cmd};
}

test('explicit opt-in and connection ownership', async () => {
  const off = fixture({...env, SECRETARY_REALTIME_KEY:''});
  expect(await off.rt.models(off.cmd)).toEqual({models:[]});
  expect(off.connections()).toBe(0);
  expect(() => off.rt.start(off.cmd, off.send)).toThrow();
  off.db.close();
  const {rt, cmd, send, db} = fixture();
  await expect(rt.models({id:2})).rejects.toThrow();
  expect(() => rt.start(cmd, () => {})).toThrow();
  expect(() => rt.start({...cmd, streamId:'bad'}, send)).toThrow();
  expect(() => rt.start({...cmd, model:'other'}, send)).toThrow();
  expect(() => rt.start({...cmd, voice:'other'}, send)).toThrow();
  db.close();
});

test('GA handshake, manual PCM turns and late transcription in call history', async () => {
  const {rt, calls, cmd, send, sent, events, ws, receive, db} = fixture();
  let ready = false;
  const ack = rt.start(cmd, send).then(() => { ready = true; });
  ws.onopen!(new Event('open'));
  receive('session.created');
  await Promise.resolve();
  expect(ready).toBeFalse();
  expect(sent[0]).toMatchObject({type:'session.update', session:{type:'realtime', audio:{
    input:{turn_detection:null, transcription:{language:'ru'}, format:{type:'audio/pcm', rate:24000}},
    output:{voice:'marin', format:{type:'audio/pcm', rate:24000}},
  }}});
  expect(() => rt.stream(cmd, send).audio(audio)).toThrow();
  receive('session.updated');
  await ack;
  expect(() => rt.stream(cmd, () => {})).toThrow();
  const stream = rt.stream(cmd, send);
  expect(() => stream.audio('AQ==')).toThrow();
  expect(() => stream.audio('!')).toThrow();
  expect(() => stream.audio('A'.repeat(64004))).toThrow();
  expect(() => stream.commit()).toThrow();
  stream.audio(audio);
  expect(sent.slice(1)).toEqual([{type:'input_audio_buffer.append', audio}]);
  stream.commit();
  expect(sent.slice(2)).toEqual([{type:'input_audio_buffer.commit'}, {type:'response.create'}]);
  receive('input_audio_buffer.committed', {item_id:'u'});
  receive('response.created', {response:{id:'r'}});
  receive('response.output_audio.delta', {response_id:'r', item_id:'a', delta:audio});
  receive('response.output_audio_transcript.done', {response_id:'r', transcript:'Привет!'});
  receive('response.done', {response:{id:'r', status:'completed'}});
  receive('conversation.item.input_audio_transcription.completed', {item_id:'u', transcript:'Алло'});
  expect(calls.transcript(cmd).messages).toEqual([{role:'user', text:'Алло'}, {role:'assistant', text:'[Воспроизведение не подтверждено]'}]);
  expect(events.map(e => e.kind)).toEqual(['ready','thinking','audio','done']);
  expect(events[2]).toEqual({type:'realtime', callId:cmd.callId, streamId:cmd.streamId, kind:'audio', audio});
  stream.cancel(50);
  expect(sent.at(-1)).toEqual({type:'conversation.item.truncate', item_id:'a', content_index:0, audio_end_ms:50});
  rt.close(send);
  expect(ws.readyState).toBe(3);
  db.close();
});

test('interrupt suppresses trailing audio, upstream errors stay private', async () => {
  const {rt, cmd, send, sent, events, receive, db} = fixture();
  const ack = rt.start(cmd, send);
  receive('session.updated');
  await ack;
  const stream = rt.stream(cmd, send);
  stream.audio(audio);
  stream.commit();
  receive('response.created', {response:{id:'r'}});
  const chunk = {response_id:'r', item_id:'a', delta:audio};
  receive('response.output_audio.delta', chunk);
  stream.cancel(500);
  expect(sent.slice(-2)).toEqual([{type:'response.cancel', response_id:'r'},
    {type:'conversation.item.truncate', item_id:'a', content_index:0, audio_end_ms:100}]);
  receive('response.output_audio.delta', chunk);
  receive('error', {error:{message:'private'}});
  expect(events.map(e => e.kind)).toEqual(['ready','thinking','audio','error']);
  expect(JSON.stringify(events)).not.toContain('private');
  expect(() => rt.stream(cmd, send)).toThrow();
  db.close();
});

test('disconnect rejects pending start and ignores late events', async () => {
  const {rt, cmd, send, events, receive, db} = fixture();
  const ack = rt.start(cmd, send);
  rt.close(send);
  await expect(ack).rejects.toThrow();
  receive('session.updated');
  expect(events).toEqual([]);
  db.close();
});

test('bounded bursts, exclusive stream and call replacement', async () => {
  const {rt, calls, cmd, send, receive, ws, db} = fixture();
  const ack = rt.start(cmd, send);
  receive('session.updated');
  await ack;
  expect(() => rt.start(cmd, send)).toThrow();
  rt.close(send, cmd.callId);
  const stream = rt.stream(cmd, send);
  const second = Buffer.alloc(48000).toString('base64');
  for (let i = 0; i < 3; i++) stream.audio(second);
  expect(() => stream.audio(second)).toThrow();
  const next = {...cmd, callId:crypto.randomUUID()};
  calls.start(next, send);
  rt.close(send, next.callId);
  expect(ws.readyState).toBe(3);
  expect(() => rt.stream(cmd, send)).toThrow();
  db.close();
});

test('stale stream commands cannot address another stream on the same socket and call', async () => {
  const {rt, cmd, send, receive, db} = fixture();
  const ack = rt.start(cmd, send);
  receive('session.updated');
  await ack;
  expect(() => rt.stream({...cmd, streamId:crypto.randomUUID()}, send).close()).toThrow();
  rt.stream(cmd, send).audio(audio);
  rt.close(send);
  db.close();
});

for (const {playedMs, trailing} of [
  {playedMs:0, trailing:false},
  {playedMs:50, trailing:false},
  {playedMs:100, trailing:false},
  {playedMs:100, trailing:true},
]) {
  test(`late transcript after cancel at ${playedMs} ms, trailing audio: ${trailing}`, async () => {
    const {rt, calls, cmd, send, receive, db} = fixture();
    const ack = rt.start(cmd, send);
    receive('session.updated');
    await ack;
    const stream = rt.stream(cmd, send);
    stream.audio(audio);
    stream.commit();
    receive('input_audio_buffer.committed', {item_id:'u'});
    receive('response.created', {response:{id:'r'}});
    receive('response.output_audio.delta', {response_id:'r', item_id:'a', delta:audio});
    stream.cancel(playedMs);
    if (trailing) receive('response.output_audio.delta', {response_id:'r', item_id:'a', delta:audio});
    receive('response.output_audio_transcript.done', {response_id:'r', transcript:'Ответ'});
    receive('response.done', {response:{id:'r', status:'completed'}});
    receive('conversation.item.input_audio_transcription.completed', {item_id:'u', transcript:'Вопрос'});
    rt.close(send);
    expect(calls.transcript(cmd).messages.map(m => m.text)).toEqual(['Вопрос', '[Воспроизведение не подтверждено]']);
    db.close();
  });
}

test('listing configured voices never initiates a provider handshake', async () => {
  const {rt, cmd, connections, sent, events, db} = fixture();
  try {
    const [first, second] = await Promise.all([rt.models(cmd),rt.models(cmd)]);
    expect(first.models[0].voices).toContain(cmd.voice);
    expect(second).toEqual(first);
    expect(connections()).toBe(0);
    expect(sent).toEqual([]);
    expect(events).toEqual([]);
  } finally { db.close(); }
});

for (const action of ['legacy', 'cancel', 'played', 'disconnect', 'early']) {
  test(`playback confirmation with early input transcript: ${action}`, async () => {
    const {rt, calls, cmd, send, sent, receive, db} = fixture();
    const ready = rt.start(cmd, send);
    receive('session.updated');
    await ready;
    const stream = rt.stream(cmd, send);
    const turnId = crypto.randomUUID();
    stream.audio(audio);
    stream.commit(action === 'legacy' ? undefined : turnId);
    receive('input_audio_buffer.committed', {item_id:'u'});
    receive('conversation.item.input_audio_transcription.completed', {item_id:'u', transcript:'Вопрос'});
    receive('response.created', {response:{id:'r'}});
    receive('response.output_audio.delta', {response_id:'r', item_id:'a', delta:audio});
    receive('response.output_audio_transcript.done', {response_id:'r', transcript:'Секретный хвост'});
    if (action === 'early') stream.cancel(40, turnId);
    receive('response.done', {response:{id:'r', status:'completed'}});
    const history = () => calls.transcript(cmd).messages.map(m => m.text);
    if (action === 'legacy') {
      const expected = ['Вопрос', '[Воспроизведение не подтверждено]'];
      expect(history()).toEqual(expected);
      const before = sent.length;
      stream.cancel(40);
      receive('conversation.item.truncated', {item_id:'a', content_index:0, audio_end_ms:40});
      expect(sent.slice(before)).toEqual([{type:'conversation.item.truncate', item_id:'a', content_index:0, audio_end_ms:40}]);
      expect(history()).toEqual(expected);
      stream.audio(audio);
      stream.commit();
      expect(sent.at(-1)).toEqual({type:'response.create'});
      rt.close(send);
      db.close();
      return;
    }
    if (action !== 'early') expect(history()).toEqual(['Вопрос']);
    stream.played(crypto.randomUUID());
    stream.cancel(10, crypto.randomUUID());
    if (action === 'cancel') stream.cancel(40, turnId);
    if (action !== 'disconnect') stream.played(turnId);
    if (action === 'cancel' || action === 'early') {
      expect(sent.at(-1)).toEqual({type:'conversation.item.truncate', item_id:'a', content_index:0, audio_end_ms:40});
      expect(sent.some(e => e.type === 'response.cancel')).toBe(action === 'early');
    }
    rt.close(send);
    expect(history()).toEqual(['Вопрос', action === 'played' ? 'Секретный хвост' : '[Ответ воспроизведён не полностью]']);
    db.close();
  });
}

test('late ASR preserves confirmed turns and stale acknowledgements cannot finish the next turn', async () => {
  const {rt, calls, cmd, send, sent, receive, db} = fixture();
  const ready = rt.start(cmd, send);
  receive('session.updated');
  await ready;
  const stream = rt.stream(cmd, send);
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  for (const id of [first, second]) {
    stream.audio(audio);
    if (id === second) stream.commit(first);
    stream.commit(id);
    receive('input_audio_buffer.committed', {item_id:id});
    receive('response.created', {response:{id}});
    receive('response.output_audio.delta', {response_id:id, item_id:'a'+id, delta:audio});
    receive('response.output_audio_transcript.done', {response_id:id, transcript:id});
    stream.played(id);
    receive('response.done', {response:{id, status:'completed'}});
    stream.played(first);
    stream.cancel(0, first);
  }
  for (const item_id of [second, first])
    receive('conversation.item.input_audio_transcription.completed', {item_id, transcript:'Вопрос'});
  expect(sent.some(e => e.type === 'conversation.item.truncate')).toBeFalse();
  expect(calls.transcript(cmd).messages.map(m => m.text)).toEqual(['Вопрос', first, 'Вопрос']);
  stream.cancel(0, second);
  rt.close(send);
  expect(calls.transcript(cmd).messages.map(m => m.text)).toEqual(['Вопрос', first, 'Вопрос', '[Ответ воспроизведён не полностью]']);
  db.close();
});

test('completed text without PCM needs no playback confirmation in either protocol', async () => {
  const {rt, calls, cmd, send, receive, db} = fixture();
  const ready = rt.start(cmd, send);
  receive('session.updated');
  await ready;
  const stream = rt.stream(cmd, send);
  for (const id of ['legacy', 'modern']) {
    stream.audio(audio);
    stream.commit(id === 'legacy' ? undefined : crypto.randomUUID());
    receive('input_audio_buffer.committed', {item_id:id});
    receive('conversation.item.input_audio_transcription.completed', {item_id:id, transcript:'Вопрос'});
    receive('response.created', {response:{id}});
    receive('response.output_text.done', {response_id:id, text:id});
    receive('response.done', {response:{id, status:'completed'}});
  }
  expect(calls.transcript(cmd).messages.map(m => m.text)).toEqual(['Вопрос', 'legacy', 'Вопрос', 'modern']);
  expect(chatTranscript(db,1)).toBe('');
  rt.close(send);
  db.close();
});

test('rate limit ends the stream without retry, success or provider details', async () => {
  for (const failedResponse of [false, true]) {
    const {rt, cmd, send, sent, events, ws, receive, db, connections} = fixture();
    const ready = rt.start(cmd, send);
    ws.onopen!(new Event('open'));
    receive('session.updated');
    await ready;
    const stream = rt.stream(cmd, send);
    stream.audio(audio);
    stream.commit();
    receive('response.created', {response:{id:'r'}});
    const error = {code:'rate_limit_exceeded', message:'private'};
    if (failedResponse) receive('response.done', {response:{id:'r', status:'failed', status_details:{error}}});
    else receive('error', {error});
    receive('response.done', {response:{id:'r', status:'completed'}});
    expect(events.map(e => e.kind)).toEqual(['ready','thinking','error']);
    expect(events.at(-1).message).toContain('лимит');
    expect(events.at(-1).closed).toBeTrue();
    expect(JSON.stringify(events)).not.toContain('private');
    expect(connections()).toBe(1);
    expect(sent.filter(e => e.type === 'response.create')).toHaveLength(1);
    expect(() => rt.stream(cmd, send)).toThrow();
    db.close();
  }
});

test('close before ASR pairs confirmed playback with an explicit missing transcript', async () => {
  const {rt, calls, cmd, send, receive, db} = fixture();
  const ready = rt.start(cmd, send);
  receive('session.updated');
  await ready;
  const stream = rt.stream(cmd, send);
  const id = crypto.randomUUID();
  stream.audio(audio);
  stream.commit(id);
  receive('input_audio_buffer.committed', {item_id:'u'});
  receive('response.created', {response:{id:'r'}});
  receive('response.output_audio.delta', {response_id:'r', item_id:'a', delta:audio});
  receive('response.output_audio_transcript.done', {response_id:'r', transcript:'Ответ'});
  receive('response.done', {response:{id:'r', status:'completed'}});
  stream.played(id);
  expect(calls.transcript(cmd).messages).toEqual([]);
  rt.close(send);
  receive('conversation.item.input_audio_transcription.completed', {item_id:'u', transcript:'Поздно'});
  expect(calls.transcript(cmd).messages).toEqual([
    {role:'user', text:'[Расшифровка недоступна]'}, {role:'assistant', text:'Ответ'},
  ]);
  db.close();
});

for (const early of [false, true]) {
  test(`commit during cancellation preserves PCM and waits for done, early cancel: ${early}`, async () => {
    const {rt, calls, cmd, send, sent, events, receive, db} = fixture();
    const ready = rt.start(cmd, send);
    receive('session.updated');
    await ready;
    const stream = rt.stream(cmd, send);
    const first = crypto.randomUUID(), second = crypto.randomUUID();
    stream.audio(audio);
    stream.commit(first);
    if (!early) receive('response.created', {response:{id:'old'}});
    stream.cancel(0, first);
    const next = Buffer.alloc(4800, 1).toString('base64');
    stream.audio(next);
    stream.commit(second);
    stream.audio(audio);
    expect(sent.slice(-3)).toEqual([
      {type:'input_audio_buffer.append', audio:next},
      {type:'input_audio_buffer.commit'},
      {type:'input_audio_buffer.append', audio},
    ]);
    if (early) receive('response.created', {response:{id:'old'}});
    receive('input_audio_buffer.committed', {item_id:'u1'});
    receive('input_audio_buffer.committed', {item_id:'u2'});
    receive('conversation.item.input_audio_transcription.completed', {item_id:'u2', transcript:'Второй'});
    receive('response.output_audio.delta', {response_id:'old', item_id:'a', delta:audio});
    expect(sent.filter(e => e.type === 'response.cancel')).toEqual([{type:'response.cancel', response_id:'old'}]);
    const creates = () => sent.filter(e => e.type === 'response.create');
    expect(creates()).toHaveLength(1);
    receive('response.done', {response:{id:'old', status:'cancelled'}});
    expect(creates()).toHaveLength(2);
    receive('error', {error:{code:'response_cancel_not_active'}});
    receive('response.created', {response:{id:'new'}});
    receive('response.done', {response:{id:'old', status:'cancelled'}});
    receive('response.output_text.done', {response_id:'new', text:'Ответ'});
    receive('response.done', {response:{id:'new', status:'completed'}});
    receive('conversation.item.input_audio_transcription.completed', {item_id:'u1', transcript:'Первый'});
    expect(creates()).toHaveLength(2);
    expect(events.map(e => [e.kind,e.turnId])).toEqual([
      ['ready',undefined], ['thinking',first], ['thinking',second], ['done',first], ['done',second],
    ]);
    expect(calls.transcript(cmd).messages.map(m => m.text)).toEqual([
      'Первый', '[Ответ воспроизведён не полностью]', 'Второй', 'Ответ',
    ]);
    rt.close(send);
    db.close();
  });
}

test('GA и Cascade используют одни идентификаторы реплик в пределах звонка', async()=>{
  let recognized = 0;
  const {rt, cmd, send, sent, ws, receive, db} = fixture(env, {
    catalog:()=>({asr:[{id:'a',name:'A'}],llm:[{id:'l',name:'L'}],tts:[{id:'t',name:'T',voices:['v']}]}),
    openAsr:()=>({ready:Promise.resolve(),audio(){},stop(){},async finish(){recognized++; return '';}}),
    async generateCloud(){throw Error('unexpected LLM');},
    async speakCloud(){throw Error('unexpected TTS');},
  });
  const cascade = async (id:string)=>{
    const call = {...cmd,streamId:crypto.randomUUID(),model:{mode:'cascade' as const,asr:'a',llm:'l',tts:'t'},voice:'v'};
    await rt.start(call,send);
    const stream = rt.stream(call,send);
    stream.audio(audio,id);
    stream.commit(id);
    await Bun.sleep(0);
    rt.close(send);
  };
  try {
    const prior = crypto.randomUUID(), next = crypto.randomUUID();
    await cascade(prior);
    expect(recognized).toBe(1);
    const ready = rt.start(cmd,send);
    ws.onopen!(new Event('open'));
    receive('session.created'); receive('session.updated'); await ready;
    const stream = rt.stream(cmd,send);
    stream.audio(audio,next);
    stream.audio(audio,prior);
    stream.commit(prior);
    expect(sent.filter(m=>m.type==='input_audio_buffer.append')).toHaveLength(1);
    stream.commit(next);
    receive('input_audio_buffer.committed',{item_id:'current'});
    receive('conversation.item.input_audio_transcription.completed',{item_id:'current', transcript:'Привет'});
    rt.close(send);
    await cascade(next);
    expect(recognized).toBe(1);
    expect(sent.filter(m=>m.type==='response.create')).toHaveLength(1);
  } finally {rt.close(send);db.close();}
});

import {liveTestClock} from './test-fixtures/live-test-clock';
test('потерянная расшифровка и прерывание до ASR не блокируют историю и дальнейшие ходы',async()=>{
  const {rt,cmd,send,ws,db,receive,sent,events}=fixture(env,{} as any);
  const clock=liveTestClock();
  try {
    const ready=rt.start(cmd,send);
    ws.onopen!(new Event('open'));
    receive('session.updated');
    await ready;
    const stream=rt.stream(cmd,send);
    for(let i=0;i<12;i++){
      const id=crypto.randomUUID();
      stream.audio(audio,id);
      stream.commit(id);
      receive('input_audio_buffer.committed',{item_id:id});
      if(i===1){stream.cancel(0,id);continue;}
      if(i===0) clock.advance(5001);
      else receive('conversation.item.input_audio_transcription.completed',{item_id:id,transcript:'Привет'});
      expect(sent.at(-1).type).toBe('response.create');
      receive('response.created',{response:{id}});
      receive('response.done',{response:{id,status:'completed'}});
    }
    const last=crypto.randomUUID();
    stream.audio(audio,last);
    stream.commit(last);
    receive('input_audio_buffer.committed',{item_id:last});
    receive('conversation.item.input_audio_transcription.completed',{item_id:last,transcript:'Секретарь, пожалуйста, отмени задачу номер 2'});
    expect(events.at(-1).action).toBe('cancel');
  } finally {rt.close(send);clock.restore();db.close();}
});

test('запоздалое подтверждение аудио после прерывания не переносит команду в новую реплику',async()=>{
  const {rt,cmd,send,ws,db,receive,sent,events}=fixture(env,{} as any);
  try {
    const ready=rt.start(cmd,send);
    ws.onopen!(new Event('open'));
    receive('session.updated');
    await ready;
    const stream=rt.stream(cmd,send);
    const speak=()=>{
      const id=crypto.randomUUID();
      stream.audio(audio,id);
      stream.commit(id);
      return id;
    };
    stream.cancel(0,speak());
    speak();
    for(const [item_id,transcript] of [['old','Поручи проверить сумму'],['new','Привет']]){
      receive('input_audio_buffer.committed',{item_id});
      receive('conversation.item.input_audio_transcription.completed',{item_id,transcript});
    }
    expect(events.some(e=>e.kind==='proposal')).toBeFalse();
    expect(sent.at(-1).type).toBe('response.create');
  } finally {rt.close(send);db.close();}
});

test('после вопроса и Поручи. нет инструмента или формы, только голосовое уточнение',async()=>{
  const {rt,cmd,send,ws,db,receive,sent,events}=fixture(env,{} as any);
  try {
    const ready=rt.start(cmd,send);
    ws.onopen!(new Event('open'));
    receive('session.updated');
    await ready;
    const stream=rt.stream(cmd,send);
    const speak=(transcript:string)=>{
      const id=crypto.randomUUID();
      stream.audio(audio,id);
      stream.commit(id);
      receive('input_audio_buffer.committed',{item_id:id});
      receive('conversation.item.input_audio_transcription.completed',{item_id:id,transcript});
      return id;
    };
    const first=speak('Ты можешь посмотреть, какая у меня завтра встреча?');
    receive('response.created',{response:{id:first}});
    receive('response.done',{response:{id:first,status:'completed'}});
    const id=speak('Поручи.');
    receive('conversation.item.input_audio_transcription.completed',{item_id:id,transcript:'Поручи проверить Lampa'});
    expect(events.some(e=>e.kind==='proposal')).toBeFalse();
    expect(sent.at(-1).response.instructions).toContain('Что именно проверить по предыдущему вопросу?');
    expect(sent.some(e=>e.response?.tools)).toBeFalse();
  } finally {rt.close(send);db.close();}
});
