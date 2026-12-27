import {afterEach, beforeEach, expect, test} from 'bun:test';
import {vercelRealtime} from './vercel-realtime';

const model = 'openai/gpt-realtime-mini';
const original = {WebSocket, fetch};
let connections: Wire[];
let requests: Request[];

class Wire {
  readyState = 0;
  bufferedAmount = 0;
  sent: any[] = [];
  onopen?: () => void;
  onmessage?: (e:{data:string}) => void;
  onclose?: (e:CloseEvent) => void;
  constructor(readonly url:string, readonly protocols:string[]) { connections.push(this); }
  send(data:string) { this.sent.push(JSON.parse(data)); }
  receive(event:object) { this.onmessage?.({data:JSON.stringify(event)}); }
  close() {
    this.readyState = 3;
    this.onclose?.(new CloseEvent('close',{code:1000,wasClean:true}));
  }
}

beforeEach(() => {
  connections = [];
  requests = [];
  Object.assign(globalThis, {WebSocket:Wire, fetch:async (url:string, init:RequestInit) => {
    requests.push(new Request(url, init));
    return Response.json({token:'synthetic-once'});
  }});
});
afterEach(() => { Object.assign(globalThis, original); });

async function connect() {
  const ws = vercelRealtime(model, 'synthetic-key');
  const received:any[] = [];
  let opened = false;
  ws.onopen = () => { opened = true; };
  ws.onmessage = e => received.push(JSON.parse(e.data));
  expect(ws.readyState).toBe(0);
  await Bun.sleep(0);
  const wire = connections[0];
  wire.readyState = 1;
  wire.onopen!();
  expect(opened).toBe(true);
  return {ws,wire,received,send:(event:object) => ws.send(JSON.stringify(event))};
}

test('ключ остаётся в POST, в WSS уходит только разовый токен', async () => {
  const {ws,wire} = await connect();
  expect(requests).toHaveLength(1);
  const r = requests[0];
  expect(r.url).toBe('https://ai-gateway.vercel.sh/v1/realtime/client-secrets');
  expect(r.method).toBe('POST');
  expect(r.redirect).toBe('error');
  expect(r.headers.get('authorization')).toBe('Bearer synthetic-key');
  expect(await r.json()).toEqual({model});
  expect(wire.url).toBe('wss://ai-gateway.vercel.sh/v4/ai/realtime-model?ai-model-id=openai%2Fgpt-realtime-mini');
  expect(wire.protocols).toEqual(['ai-gateway-realtime.v1','ai-gateway-auth.synthetic-once']);
  wire.bufferedAmount = 300000;
  expect(ws.bufferedAmount).toBe(300000);
  ws.close();
  expect(wire.readyState).toBe(3);
});

test('ручной ход — реальные commit и ASR до явного запроса с инструкцией', async () => {
  const {wire,received,send} = await connect();
  const format = {type:'audio/pcm',rate:24000};
  const transcription = {model:'gpt-4o-mini-transcribe',language:'ru'};
  send({type:'session.update',session:{instructions:'Кратко',output_modalities:['audio'],max_output_tokens:1024,
    audio:{input:{format,turn_detection:null,transcription},output:{format,voice:'marin'}}}});
  expect(wire.sent[0]).toEqual({type:'session-update',config:{instructions:'Кратко',voice:'marin',
    outputModalities:['audio'],inputAudioFormat:format,outputAudioFormat:format,
    inputAudioTranscription:transcription,turnDetection:{type:'disabled'},providerOptions:{max_output_tokens:1024}}});
  expect(received).toEqual([]);
  wire.receive({type:'session-updated',raw:{session:{model:'gpt-realtime-mini'}}});
  send({type:'input_audio_buffer.append',audio:'AAABAA=='});
  send({type:'input_audio_buffer.commit'});
  expect(wire.sent.slice(1)).toEqual([{type:'input-audio-append',audio:'AAABAA=='},{type:'input-audio-commit'}]);
  expect(received).toHaveLength(1);
  wire.receive({type:'audio-committed',itemId:'user1'});
  wire.receive({type:'input-transcription-completed',itemId:'user1',transcript:'Проверь места'});
  expect(received).toEqual([{type:'session.updated',session:{model:'gpt-realtime-mini'}},
    {type:'input_audio_buffer.committed',item_id:'user1'},
    {type:'conversation.item.input_audio_transcription.completed',item_id:'user1',transcript:'Проверь места'}]);
  expect(wire.sent).toHaveLength(3);
  send({type:'response.create',response:{instructions:'Задача принята'}});
  expect(wire.sent[3]).toEqual({type:'response-create',options:{instructions:'Задача принята'}});
  expect(received).toHaveLength(3);
});

test('звук и завершение относятся к исходному ответу, поздняя отмена не задевает следующий', async () => {
  const {wire,received,send} = await connect();
  send({type:'response.create'});
  wire.receive({type:'response-created',responseId:'r'});
  wire.receive({type:'audio-delta',responseId:'r',itemId:'i',delta:'AAABAA=='});
  send({type:'response.cancel',response_id:'r'});
  send({type:'conversation.item.truncate',item_id:'i',content_index:0,audio_end_ms:80});
  wire.receive({type:'response-done',responseId:'r',status:'cancelled'});
  expect(received).toEqual([{type:'response.created',response:{id:'r'}},
    {type:'response.output_audio.delta',response_id:'r',item_id:'i',delta:'AAABAA=='},
    {type:'response.done',response:{id:'r',status:'cancelled'}}]);
  wire.receive({type:'response-created',responseId:'next'});
  send({type:'response.cancel',response_id:'r'});
  expect(wire.sent).toEqual([{type:'response-create'},{type:'response-cancel'},
    {type:'conversation-item-truncate',itemId:'i',contentIndex:0,audioEndMs:80}]);
  wire.receive({type:'audio-transcript-done',responseId:'next',itemId:'j',transcript:'Ответ'});
  expect(received.at(-1)).toEqual({type:'response.output_audio_transcript.done',response_id:'next',item_id:'j',transcript:'Ответ'});
});

test('отказ ASR не превращается в распознанную команду', async () => {
  const {wire,received} = await connect();
  const raw = {type:'conversation.item.input_audio_transcription.failed',item_id:'a'};
  wire.receive({type:'custom',raw});
  expect(received).toEqual([raw]);
  expect(wire.sent).toEqual([]);
});

test('закрытие до получения токена исключает позднее подключение', async () => {
  const ws = vercelRealtime(model,'synthetic-key');
  ws.close();
  await Bun.sleep(0);
  expect(ws.readyState).toBe(3);
  expect(connections).toEqual([]);
});

test('ошибка авторизации закрывает соединение без передачи тела ошибки', async () => {
  Object.assign(globalThis,{fetch:async () => new Response('private-marker',{status:401})});
  const ws = vercelRealtime(model,'synthetic-key');
  const events:string[] = [];
  ws.onerror = e => events.push(e.type);
  ws.onclose = e => events.push(e.type + e.reason);
  await Bun.sleep(0);
  expect(events).toEqual(['error','close']);
  expect(connections).toEqual([]);
});

test('Gemini и неизвестная модель отклоняются до авторизации', () => {
  expect(() => vercelRealtime('google/gemini-live-1','synthetic-key')).toThrow('response.create');
  expect(() => vercelRealtime('other','synthetic-key')).toThrow();
  expect(requests).toEqual([]);
});

for (const event of [
  {type:'session-updated',raw:{session:{audio:{input:{turn_detection:{type:'server_vad'}}}}}},
  {type:'audio-committed'},
  {type:'input-transcription-completed',transcript:'Без адресата'},
  {type:'audio-delta',responseId:'r',delta:'AAABAA=='},
]) test('некорректное событие закрывает соединение — ' + event.type, async () => {
  const {wire,ws,received} = await connect();
  let errors = 0;
  ws.onerror = () => { errors++; };
  wire.receive(event);
  wire.receive({type:'audio-committed',itemId:'late'});
  expect(errors).toBe(1);
  expect(ws.readyState).toBe(3);
  expect(received).toEqual([]);
});

import {Realtime} from './realtime';
import {VoiceCalls} from './calls';
import {LiveChat} from './live-chat';
import {taskFixture} from './test-fixtures/task-fixture';

const setup = taskFixture();
test('Vercel V4 → подтверждённое поручение → результат → продолжение и прерывание',async()=>{
  const {db,sessions,live,calls:turns}=setup();
  const calls=new VoiceCalls(db,()=>{});
  const events:any[]=[];
  const owner=(e:object)=>events.push(e);
  const rt=new Realtime(calls,()=>{},{
    SECRETARY_REALTIME_ENDPOINT:'wss://ai-gateway.vercel.sh/v4/ai/realtime-model',
    SECRETARY_REALTIME_KEY:'fixture',SECRETARY_REALTIME_MODEL:model,
  },undefined,live,new LiveChat(sessions,db));
  const cmd={id:1,model,voice:'marin',callId:crypto.randomUUID(),streamId:crypto.randomUUID()};
  try {
    calls.start(cmd,owner);
    const ready=rt.start(cmd,owner);
    await Bun.sleep(0);
    const w=connections[0];
    w.readyState=1;
    w.onopen!();
    expect(w.sent[0].type).toBe('session-update');
    w.receive({type:'session-updated'});
    await ready;
    const stream=rt.stream(cmd,owner);
    const say=(transcript:string)=>{
      const itemId=crypto.randomUUID();
      stream.audio(Buffer.alloc(4800).toString('base64'),itemId);
      stream.commit(itemId);
      w.receive({type:'audio-committed',itemId});
      w.receive({type:'input-transcription-completed',itemId,transcript});
      return itemId;
    };
    const done=(responseId:string)=>{
      w.receive({type:'response-created',responseId});
      w.receive({type:'response-done',responseId,status:'completed'});
    };
    const id=say('Поручи проверить сумму два плюс два');
    const offer=events.at(-1);
    expect(offer.kind).toBe('proposal');
    expect(turns).toHaveLength(0);
    await stream.decision(offer);
    await expect(stream.decision(offer)).rejects.toThrow();
    expect(turns).toHaveLength(1);
    expect(w.sent.at(-1).type).toBe('response-create');
    done(id);
    turns[0].options.onEvent({type:'result',result:'Ответ четыре'});
    turns[0].finish(true);
    await Bun.sleep(0);
    turns[1].finish(true);
    await Bun.sleep(0);
    const check=say('Статус поручения номер '+live.list()[0].id);
    await stream.decision(events.at(-1));
    expect(events.at(-1).preview).toContain('Ответ четыре');
    expect(JSON.stringify(w.sent)).not.toContain('Ответ четыре');
    await stream.decision(events.at(-1));
    expect(w.sent.at(-1).options.instructions).toContain('Ответ четыре');
    done(check);
    const responseId=say('Расскажи о море');
    w.receive({type:'response-created',responseId});
    stream.cancel(0,responseId);
    expect(w.sent.at(-1).type).toBe('response-cancel');
    expect(live.list()).toHaveLength(1);
  } finally {rt.close(owner); calls.close(owner); db.close();}
});
