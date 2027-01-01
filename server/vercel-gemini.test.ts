import {afterEach, beforeEach, expect, test} from 'bun:test';
import {vercelRealtime} from './vercel-realtime';

const model = 'google/gemini-live-1';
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

async function connect(transcribe=false) {
  const ws = vercelRealtime(model,'synthetic-key');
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
  ws.send(JSON.stringify(transcribe ? {type:'transcription.start'} : {type:'session.start',session:{model,instructions:'Говори по-русски'}}));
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
  expect(wire.url).toBe('wss://ai-gateway.vercel.sh/v4/ai/realtime-model?ai-model-id=google%2Fgemini-live-1');
  expect(wire.protocols).toEqual(['ai-gateway-realtime.v1','ai-gateway-auth.synthetic-once']);
  wire.bufferedAmount = 300000;
  expect(ws.bufferedAmount).toBe(300000);
  ws.close();
  expect(wire.readyState).toBe(3);
});

const ready = {type:'session-created',raw:{setupComplete:{}}};
const input = (transcript:string, itemId='u') => ({type:'input-transcription-completed',itemId,transcript});
const call = {type:'function-call-arguments-done',callId:'c1',name:'delegate_to_secretary',arguments:'{}'};
const result = {type:'session.commentary.append',delegation_id:'c1',content:'Поручение подтверждено'};
const audio = {type:'audio-delta',responseId:'a',itemId:'o',delta:'AAABAA=='};

test('настройка и двусторонний PCM 24 кГц без ручной генерации',async()=>{
  const {wire,received,send} = await connect();
  const format = {type:'audio/pcm',rate:24000};
  expect(wire.sent[0]).toMatchObject({type:'session-update',config:{
    inputAudioFormat:format,outputAudioFormat:format,outputModalities:['audio'],
    inputAudioTranscription:{},outputAudioTranscription:{},
    tools:[{type:'function',name:call.name,parameters:{type:'object',properties:{}}}],
  }});
  expect(wire.sent[0].config.instructions).toContain('Говори по-русски');
  expect(received).toEqual([]);
  wire.receive(ready);
  wire.receive({type:'session-started'});
  send({type:'session.input_audio.append',audio:audio.delta});
  expect(wire.sent.slice(1)).toEqual([{type:'input-audio-append',audio:audio.delta}]);
  expect(received).toEqual([{type:'session.started'}]);
  wire.receive(audio);
  wire.receive({type:'audio-transcript-delta',responseId:'a',delta:'Привет'});
  wire.receive({type:'audio-transcript-done',responseId:'a',transcript:'Привет'});
  expect(received.slice(1)).toEqual([{type:'session.output_audio.delta',delta:audio.delta},
    {type:'session.output_transcript.delta',delta:'Привет'}]);
});

test('накопительная ASR и один результат завершённого вызова после подтверждения',async()=>{
  const {wire,received,send} = await connect();
  wire.receive(ready);
  wire.receive(input('Проверь'));
  wire.receive(input('Проверь места'));
  wire.receive(input('Проверь места'));
  wire.receive({...call,type:'function-call-arguments-delta'});
  expect(received.slice(1)).toEqual([{type:'session.input_transcript.delta',delta:'Проверь'},
    {type:'session.input_transcript.delta',delta:' места'}]);
  wire.receive(call);
  wire.receive(call);
  expect(received.slice(3)).toEqual([{type:'session.delegation.created',requiresResult:true,delegation:{id:'c1',target:'client'}}]);
  send({...result,delegation_id:'чужой'});
  expect(wire.sent).toHaveLength(1);
  send(result);
  send(result);
  expect(wire.sent.slice(1)).toEqual([{type:'conversation-item-create',item:{
    type:'function-call-output',callId:'c1',name:call.name,output:JSON.stringify({result:result.content}),
  }}]);
});

test('отзыв функции снимает ожидание, поздние события не возвращают поручение',async()=>{
  const {wire,received,send} = await connect();
  wire.receive(ready);
  wire.receive(input('Проверь'));
  wire.receive(call);
  wire.receive({type:'custom',rawType:'toolCallCancellation',raw:{toolCallCancellation:{ids:['c1','c2']}}});
  send(result);
  wire.receive({...call,callId:'c2'});
  expect(received.at(-1)).toEqual({type:'session.delegation.cancelled',delegation_id:'c1'});
  expect(wire.sent).toHaveLength(1);
});

for (const local of [true,false]) test('перебивание без отмены поручения, локальное='+local,async()=>{
  const {wire,received,send} = await connect();
  wire.receive(ready);
  wire.receive(input('Проверь'));
  wire.receive(call);
  wire.receive(audio);
  if (local) send({type:'session.interrupt'});
  else wire.receive({type:'speech-started'});
  wire.receive(audio);
  wire.receive({type:'audio-transcript-delta',responseId:'a',delta:'Хвост'});
  expect(received.at(-1)).toEqual({type:'session.output_audio.interrupted'});
  send(result);
  expect(wire.sent.slice(1).map(e=>e.type)).toEqual(['conversation-item-create']);
  wire.receive({...audio,responseId:'b'});
  expect(received.at(-1)).toEqual({type:'session.output_audio.delta',delta:audio.delta});
});

test('без речи или с подставленными аргументами поручения нет',async()=>{
  const {wire,received} = await connect();
  wire.receive(ready);
  wire.receive(call);
  wire.receive(input('Отправь'));
  wire.receive({...call,callId:'c2',arguments:'{"target":5}'});
  expect(received.some(e=>e.type==='session.delegation.created')).toBe(false);
  expect(wire.sent.slice(1).map(e=>e.item.callId)).toEqual(['c1','c2']);
});

test('закрытие Bidi без фиктивного usage',async()=>{
  const {wire,received,send,ws} = await connect();
  wire.receive(ready);
  send({type:'session.close'});
  expect(ws.readyState).toBe(3);
  expect(wire.sent).toHaveLength(1);
  expect(received).toHaveLength(1);
});

test('Interactions завершает сессию штатным событием',async()=>{
  const {wire,received,send,ws} = await connect();
  wire.receive({type:'session-created',raw:{event_type:'interaction.created'}});
  send({type:'session.close'});
  expect(wire.sent.at(-1)).toEqual({type:'session-close'});
  expect(ws.readyState).toBe(1);
  wire.receive({type:'session-closed',reason:'completed'});
  expect(received.at(-1)).toEqual({type:'session.closed',reason:'completed'});
  expect(ws.readyState).toBe(3);
});

test('отмена подключения не открывает сокет после получения токена',async()=>{
  const ws = vercelRealtime(model,'synthetic-key');
  ws.close();
  await Bun.sleep(0);
  expect(connections).toEqual([]);
});

test('повтор финальной ASR после конца ответа не открывает новое поручение',async()=>{
  const {wire,received} = await connect();
  wire.receive(ready);
  wire.receive(input('Проверь места'));
  wire.receive({type:'response-done',responseId:'a',status:'completed'});
  wire.receive(input('Проверь места'));
  wire.receive(call);
  expect(received.map(e=>e.type)).toEqual(['session.started','session.input_transcript.delta']);
  wire.receive(input('Проверь места','u2'));
  wire.receive({...call,callId:'c2'});
  expect(received.at(-1)).toEqual({type:'session.delegation.created',requiresResult:true,delegation:{id:'c2',target:'client'}});
});

test('чужая модель в подтверждении закрывает сокет до начала передачи звука',async()=>{
  const {ws,wire,received} = await connect();
  wire.receive({type:'session-created',raw:{interaction:{model:'other'}}});
  expect(ws.readyState).toBe(3);
  expect(received).toEqual([]);
});

test('повторная функция при занятом подтверждении получает отказ по собственному ID',async()=>{
  const {wire,received,send} = await connect();
  wire.receive(ready);
  wire.receive(input('Проверить'));
  wire.receive(call);
  wire.receive(input('Ещё','u2'));
  wire.receive({...call,callId:'c2'});
  send(result);
  expect(received.filter(e=>e.type==='session.delegation.created')).toHaveLength(1);
  expect(wire.sent.slice(1).map(e=>e.item.callId)).toEqual(['c2','c1']);
});

test('при исчерпании лимита ASR сессия закрывается без повторного использования идентификаторов',async()=>{
  const {wire,ws,received} = await connect();
  wire.receive(ready);
  for (let i=0;i<4112;i++) wire.receive(input('а','u'+i));
  expect(ws.readyState).toBe(1);
  wire.receive(input('повтор','u0'));
  expect(received).toHaveLength(4113);
  wire.receive(input('новая','next'));
  expect(ws.readyState).toBe(3);
  expect(received).toHaveLength(4113);
});

const prelude={type:'audio-transcript-delta',responseId:'a',delta:'Передаю'};
const toolCall={...call,responseId:'a'};
const done={type:'response-done',responseId:'a',status:'completed'};

for(const phrase of ['Секретарь, поручи проверить места','Прочитай последний отчёт.']) test(phrase+' Gemini: «Передаю» и PCM до функции не попадают в звонок, ответ после подтверждения слышен',async()=>{
  const {wire,received,send}=await connect();
  wire.receive(ready);
  wire.receive(input(phrase));
  wire.receive(audio);
  wire.receive(prelude);
  wire.receive({type:'audio-done',responseId:'a'});
  expect(received.map(e=>e.type)).toEqual(['session.started','session.input_transcript.delta']);
  wire.receive(toolCall);
  wire.receive(toolCall);
  wire.receive(audio);
  expect(received.slice(2).map(e=>e.type)).toEqual(['session.delegation.created']);
  expect(wire.sent).toHaveLength(1);
  send(result);
  wire.receive({...audio,responseId:'b'});
  expect(received.at(-1)).toEqual({type:'session.output_audio.delta',delta:audio.delta});
  expect(wire.sent[1].item.callId).toBe(call.callId);
});

test('Gemini: разговор идёт без задержки, поздняя функция не забирает вопрос',async()=>{
  const {wire,received}=await connect();
  wire.receive(ready);
  wire.receive(input('Как настроение?'));
  wire.receive(audio);
  expect(received.at(-1).type).toBe('session.output_audio.delta');
  wire.receive(toolCall);
  expect(received.some(e=>e.type==='session.delegation.created')).toBe(false);
});

for (const boundary of ['done','interrupt','cancel','next','timeout']) test('Gemini: старое вступление и вызов после '+boundary,async()=>{
  const {wire,received,send}=await connect();
  wire.receive(ready);
  wire.receive(input('Поручи проверить места'));
  wire.receive(prelude);
  if (boundary==='done') wire.receive(done);
  if (boundary==='interrupt') send({type:'session.interrupt'});
  if (boundary==='cancel') wire.receive({type:'custom',rawType:'toolCallCancellation',raw:{toolCallCancellation:{ids:['c1']}}});
  if (boundary==='next') wire.receive(input('Поручи проверить билеты','u2'));
  const now=performance.now;
  try {
    if (boundary==='timeout') performance.now=()=>now.call(performance)+16000;
    wire.receive(toolCall);
  } finally { performance.now=now; }
  wire.receive(audio);
  expect(received.some(e=>e.type==='session.delegation.created'||e.type.endsWith('.delta')&&e.type!=='session.input_transcript.delta')).toBe(false);
  if (boundary!=='next') wire.receive(input('Поручи проверить билеты','u2'));
  wire.receive({...toolCall,responseId:'b',callId:'c2'});
  expect(received.at(-1).delegation?.id).toBe('c2');
});

test('Gemini: обсуждение команды не блокирует обычную речь',async()=>{
  const {wire,received}=await connect();
  wire.receive(ready);
  wire.receive(input('Что означает слово «поручи»?'));
  wire.receive(audio);
  expect(received.at(-1)).toEqual({type:'session.output_audio.delta',delta:audio.delta});
});

test('Gemini: поздний хвост расшифровки после отмены не открывает второе поручение',async()=>{
  const {wire,received,send}=await connect();
  wire.receive(ready);
  wire.receive(input('Передай секретарю'));
  wire.receive(audio);
  wire.receive(toolCall);
  wire.receive({type:'custom',rawType:'toolCallCancellation',raw:{toolCallCancellation:{ids:['c1']}}});
  send(result);
  wire.receive(input('Передай секретарю.'));
  wire.receive({...toolCall,callId:'late',responseId:'later'});
  wire.receive(audio);
  expect(received.map(e=>e.type)).toEqual(['session.started','session.input_transcript.delta',
    'session.delegation.created','session.delegation.cancelled']);
  expect(wire.sent.slice(1).map(e=>e.item.callId)).toEqual(['late']);
});

test('Отказ от запуска не озвучивает преждевременное «отменяю»',async()=>{
  const {wire,received}=await connect();
  wire.receive(ready);
  wire.receive(input('Не запускай поиск, ничего не отправляй.'));
  wire.receive(audio);
  wire.receive({...prelude,delta:'Отменяю'});
  wire.receive(toolCall);
  expect(received.map(e=>e.type)).toEqual(['session.started','session.input_transcript.delta']);
  expect(wire.sent.at(-1).item.callId).toBe(call.callId);
  expect(wire.sent.at(-1).item.output).toContain('не выполнялось');
});

test('Промежуточное обращение к Secretary сохраняет продолжение ASR и не пропускает PCM',async()=>{
  const {wire,received}=await connect();
  wire.receive(ready);
  wire.receive(input('Секретарь,'));
  wire.receive(audio);
  wire.receive(input('Секретарь, поручи проверить сумму'));
  wire.receive(toolCall);
  expect(received.map(e=>e.type)).toEqual(['session.started','session.input_transcript.delta',
    'session.input_transcript.delta','session.delegation.created']);
  expect(received[2].delta).toBe(' поручи проверить сумму');
});

test('Отказ владельца отсекает позднее аудио того же вызова',async()=>{
  const {wire,received,send}=await connect();
  wire.receive(ready);
  wire.receive(input('Поручи проверить сумму'));
  wire.receive(toolCall);
  send({...result,content:'Владелец отказался. Действие не выполнялось.'});
  wire.receive(audio);
  wire.receive(prelude);
  expect(received.at(-1).type).toBe('session.delegation.created');
  wire.receive({...audio,responseId:'next'});
  expect(received.at(-1).type).toBe('session.output_audio.delta');
});

test('Чтение Gemini связывает PCM и продолжение расшифровки с одним ответом',async()=>{
  const {wire,received,send}=await connect();
  wire.receive(ready);
  wire.receive(input('Прочитай последний отчёт'));
  wire.receive(toolCall);
  send({...result,content:JSON.stringify({read_verbatim:'Парк Победы и Парк Горького'})});
  wire.receive({...prelude,delta:'Парк Победы и '});
  wire.receive({...audio,responseId:'4'});
  const count=received.length;
  wire.receive({...prelude,responseId:'5',delta:'Парк Горького'});
  wire.receive({...audio,responseId:'5'});
  expect(received).toHaveLength(count);
  wire.receive({...prelude,responseId:'4',delta:'Парк Горького'});
  expect(received.at(-1)).toEqual({type:'session.output_transcript.delta',delta:'Парк Горького'});
});

test('Повтор функции до начала чтения не меняет поручение и не теряет начало ответа',async()=>{
  const {wire,received,send}=await connect();
  wire.receive(ready);
  wire.receive(input('Прочитай последний отчёт'));
  wire.receive(toolCall);
  send({...result,content:JSON.stringify({read_verbatim:'Парк Победы и Парк Горького'})});
  wire.receive({...toolCall,callId:'again',responseId:'4'});
  expect(received.filter(e=>e.type==='session.delegation.created')).toHaveLength(1);
  expect(wire.sent.at(-1).item.callId).toBe('again');
  expect(wire.sent.at(-1).item.output).not.toContain('Парк Победы');
  const count=received.length;
  wire.receive({...prelude,delta:'Парк'});
  wire.receive({...audio,responseId:'4'});
  wire.receive({...prelude,responseId:'4',delta:'Парк Победы и '});
  expect(received).toHaveLength(count);
  wire.receive({...audio,responseId:'5'});
  wire.receive({...prelude,responseId:'6',delta:'чужой ответ'});
  wire.receive({...prelude,responseId:'5',delta:'Парк Горького'});
  expect(received.slice(count).map(e=>e.delta)).toEqual(['Парк Победы и ',audio.delta,'Парк Горького']);
});

test('Повтор функции после префикса сохраняет его без склейки со старым или промежуточным ответом',async()=>{
  const {wire,received,send}=await connect();
  wire.receive(ready);
  wire.receive(input('Прочитай последний отчёт'));
  wire.receive(toolCall);
  send({...result,content:JSON.stringify({read_verbatim:'Парк Победы и Парк Горького'})});
  const count=received.length;
  wire.receive({...prelude,delta:'Парк Победы и '});
  wire.receive({...toolCall,callId:'again',responseId:'4'});
  wire.receive({...prelude,delta:'Пар'});
  wire.receive({...prelude,responseId:'4',delta:'Парк'});
  wire.receive({...audio,responseId:'4'});
  expect(received).toHaveLength(count);
  wire.receive({...audio,responseId:'5'});
  wire.receive({...prelude,responseId:'6',delta:'чужой ответ'});
  wire.receive({...prelude,responseId:'5',delta:'Парк Горького.'});
  expect(received.slice(count).map(e=>e.delta)).toEqual(['Парк Победы и ',audio.delta,'Парк Горького.']);
  expect(received.filter(e=>e.type==='session.delegation.created')).toHaveLength(1);
});

test('Gemini распознаёт речь для Secretary без функции и голосовых обещаний',async()=>{
  const {wire,ws}=await connect(true);
  const {config}=wire.sent[0];
  expect(config.instructions).toContain('Распознай');
  expect(config.instructions).not.toContain('delegate_to_secretary');
  expect(config.tools).toBeUndefined();
  expect(config.inputAudioTranscription).toEqual({});
  ws.close();
});
