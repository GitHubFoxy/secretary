import {afterEach, beforeEach, expect, test} from 'bun:test';
import {lkAsr, lkMedia, lkSpeak} from './lk-media';

const token = 'synthetic.test.jwt';
const nova = 'deepgram/nova-3', inworld = 'inworld/inworld-tts-2';
const pcm = 'AAABAA==';
const format = {encoding:'pcm_s16le', sample_rate:'24000', language:'ru', extra:{}};
const original = globalThis.WebSocket;
let socket:Socket;
let connections = 0;

class Socket {
  readyState = 0;
  sent:object[] = [];
  onopen!:()=>void;
  onmessage!:(event:{data:string})=>void;
  onclose!:(event:{code:number})=>void;
  onerror!:()=>void;
  constructor(readonly url:string, readonly options:object) {
    connections++;
    socket = this;
  }
  open() { this.readyState = 1; this.onopen(); }
  send(data:string) { this.sent.push(JSON.parse(data)); }
  frame(type:string, fields = {}) { this.onmessage({data:JSON.stringify({type,...fields})}); }
  close(code = 1000) { this.readyState = 3; this.onclose({code}); }
}
beforeEach(() => {
  connections = 0;
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
});
afterEach(() => { globalThis.WebSocket = original; });

test('only Russian routes and bare JWTs, no connection on invalid input', async () => {
  const catalog = lkMedia();
  expect(catalog.asr.map(m=>m.id)).toEqual([nova]);
  expect(catalog.tts.map(m=>m.id)).toEqual([inworld]);
  catalog.tts[0].voices.push('other');
  expect(lkMedia().tts[0].voices).toEqual(['Lev','Vadim']);
  expect(() => lkAsr('auto',token)).toThrow();
  expect(() => lkAsr(nova,token+'\r\nX: bad')).toThrow();
  const signal = new AbortController().signal;
  for (const [model,key,voice,text] of [
    ['auto',token,'Lev','тест'],[inworld,'Bearer '+token,'Lev','тест'],
    [inworld,token,'other','тест'],[inworld,token,'Lev','  '],
  ]) await expect(lkSpeak(model,key,voice,text,signal,()=>{})).rejects.toThrow();
  expect(connections).toBe(0);
});

async function recording() {
  const stream = lkAsr(nova,token);
  socket.open();
  await stream.ready;
  stream.audio(pcm);
  return stream;
}

test('STT preserves all finals across finalize, even after session.finalized', async () => {
  const stream = await recording();
  expect(socket.url).toBe('wss://agent-gateway.livekit.cloud/v1/stt?model=deepgram%2Fnova-3');
  expect(socket.options).toEqual({followRedirects:false, headers:{Authorization:'Bearer '+token}});
  socket.frame('session.created');
  socket.frame('start_of_speech');
  socket.frame('interim_transcript',{transcript:'про'});
  socket.frame('final_transcript',{transcript:' Проверка. '});
  const result = stream.finish();
  expect(socket.sent).toEqual([
    {type:'session.create',model:nova,settings:format},
    {type:'input_audio',audio:pcm},{type:'session.finalize'},
  ]);
  expect(()=>stream.audio(pcm)).toThrow();
  await expect(stream.finish()).rejects.toThrow();
  socket.frame('session.finalized');
  socket.frame('final_transcript',{transcript:'Раз.'});
  socket.frame('preflight_transcript',{transcript:'дв'});
  socket.frame('final_transcript',{transcript:'Два.'});
  socket.frame('final_transcript');
  socket.frame('session.closed');
  expect(await result).toBe('Проверка. Раз. Два.');
  expect(socket.readyState).toBe(3);
});

test('STT drains a final when the gateway stays open', async () => {
  const stream = await recording();
  const result = stream.finish();
  socket.frame('final_transcript',{transcript:'Финал'});
  expect(await result).toBe('Финал');
  expect(socket.readyState).toBe(3);
}, 6000);

test('STT rejects premature, malformed and empty input, and supports cancellation', async () => {
  const stream = lkAsr(nova,token);
  expect(()=>stream.audio(pcm)).toThrow();
  socket.open();
  await stream.ready;
  for (const data of ['','AA==',pcm+'!', 'A'.repeat(64004)]) expect(()=>stream.audio(data)).toThrow();
  await expect(stream.finish()).rejects.toThrow();
  stream.audio(pcm);
  const result = stream.finish();
  stream.stop();
  stream.stop();
  await expect(result).rejects.toThrow();
  const next = lkAsr(nova,token);
  socket.onerror();
  await expect(next.ready).rejects.toThrow();
});

test('STT fails on interrupted or incomplete responses and redacts details', async () => {
  for (const event of ['error','fallback_activated','disconnect','partial','broken']) {
    const stream = await recording();
    const result = stream.finish();
    if (event === 'disconnect') socket.close(1006);
    else if (event === 'partial') {
      socket.frame('final_transcript',{transcript:'А'});
      socket.frame('interim_transcript',{transcript:'Б'});
      socket.close();
    } else if (event === 'broken') socket.onmessage({data:'{'});
    else socket.frame(event,{message:token});
    await expect(result).rejects.toThrow(/^Поток распознавания LiveKit прерван$/);
    expect(socket.readyState).toBe(3);
  }
});

function speak(chunks:string[], signal = new AbortController().signal) {
  return lkSpeak(inworld,token,'Vadim','Проверка.',signal,chunk=>chunks.push(chunk));
}

test('TTS streams PCM16 in order and requests no fallback', async () => {
  const chunks:string[] = [];
  const result = speak(chunks);
  socket.open();
  expect(socket.url).toBe('wss://agent-gateway.livekit.cloud/v1/tts?model=inworld%2Finworld-tts-2');
  expect(socket.options).toEqual({followRedirects:false, headers:{Authorization:'Bearer '+token}});
  expect(socket.sent).toEqual([
    {type:'session.create',model:inworld,voice:'Vadim',...format,
      fallback:{models:[],disable_system_default_fallback:true}},
    {type:'input_transcript',transcript:'Проверка. ',
      generation_config:{voice:'Vadim',model:inworld,language:'ru'},extra:{}},
    {type:'session.flush'},
  ]);
  socket.frame('session.created');
  socket.frame('output_audio',{audio:pcm});
  expect(chunks).toEqual([pcm]);
  socket.frame('output_alignment');
  socket.frame('output_audio',{audio:'AA=='});
  socket.frame('output_audio',{audio:'AA=='});
  socket.frame('done');
  socket.frame('output_audio',{audio:pcm});
  await result;
  expect(chunks).toEqual([pcm,'AAA=']);
  expect(socket.readyState).toBe(3);
});

test('TTS rejects empty, invalid, interrupted or substituted audio', async () => {
  const chunks:string[] = [];
  for (const event of ['done','error','fallback_activated','disconnect','output_audio']) {
    const result = speak(chunks);
    socket.open();
    if (event === 'disconnect') socket.close();
    else socket.frame(event,{message:token,audio:'invalid!'});
    socket.frame('output_audio',{audio:pcm});
    await expect(result).rejects.toThrow(/^Поток синтеза LiveKit прерван$/);
    expect(socket.readyState).toBe(3);
  }
  expect(chunks).toEqual([]);
});

test('TTS abort prevents connection or further emission', async () => {
  const chunks:string[] = [];
  const controller = new AbortController();
  const result = speak(chunks,controller.signal);
  socket.open();
  socket.frame('output_audio',{audio:pcm});
  controller.abort();
  socket.frame('output_audio',{audio:pcm});
  await expect(result).rejects.toBe(controller.signal.reason);
  await expect(speak(chunks,controller.signal)).rejects.toBe(controller.signal.reason);
  expect(chunks).toEqual([pcm]);
  expect(connections).toBe(1);
  expect(socket.readyState).toBe(3);
});

test('TTS rejects a truncated last sample even after valid audio', async () => {
  const chunks:string[] = [];
  const result = speak(chunks);
  socket.open();
  socket.frame('output_audio',{audio:'AAAA'});
  socket.frame('done');
  await expect(result).rejects.toThrow();
  expect(chunks).toEqual(['AAA=']);
});
