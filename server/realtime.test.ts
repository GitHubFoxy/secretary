import { expect, test } from 'bun:test';
import { VoiceCalls } from './calls';
import { openDatabase, writeEvent } from './database';
import { Realtime } from './realtime';

const env = {SECRETARY_REALTIME_ENDPOINT:'wss://mock.invalid/v1/realtime', SECRETARY_REALTIME_KEY:'fixture', SECRETARY_REALTIME_MODEL:'gpt-realtime'};
const audio = Buffer.alloc(4800).toString('base64');

function fixture(settings = env) {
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
  const rt = new Realtime(calls, event => writeEvent(db, 1, event), settings, url => {
    expect(url.searchParams.get('model')).toBe('gpt-realtime');
    return ws;
  });
  const cmd = {id:1, callId:crypto.randomUUID(), streamId:crypto.randomUUID(), model:'gpt-realtime', voice:'marin'};
  calls.start(cmd, send);
  return {db, calls, events, send, sent, ws, receive, rt, cmd};
}

test('explicit opt-in and connection ownership', () => {
  const off = fixture({...env, SECRETARY_REALTIME_KEY:''});
  expect(off.rt.models(off.cmd)).toEqual({models:[]});
  expect(() => off.rt.start(off.cmd, off.send)).toThrow();
  off.db.close();
  const {rt, cmd, send, db} = fixture();
  expect(rt.models(cmd).models[0].voices).toContain(cmd.voice);
  expect(() => rt.models({id:2})).toThrow();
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
  expect(calls.transcript(cmd).messages).toEqual([{role:'user', text:'Алло'}, {role:'assistant', text:'Привет!'}]);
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

for (const {playedMs, trailing, expected} of [
  {playedMs:0, trailing:false, expected:['Вопрос']},
  {playedMs:50, trailing:false, expected:['Вопрос']},
  {playedMs:100, trailing:false, expected:['Вопрос','Ответ']},
  {playedMs:100, trailing:true, expected:['Вопрос']},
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
    expect(calls.transcript(cmd).messages.map(m => m.text)).toEqual(expected);
    db.close();
  });
}
