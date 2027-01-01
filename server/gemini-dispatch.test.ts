import { expect, test } from 'bun:test';
import { VoiceCalls } from './calls';
import { LiveChat } from './live-chat';
import { Realtime } from './realtime';
import { taskFixture } from './test-fixtures/task-fixture';

const setup = taskFixture();
const model = 'google/gemini-live-1';
const endpoint = 'wss://ai-gateway.vercel.sh/v4/ai/realtime-model';
const name = 'delegate_to_secretary';

class Wire {
  readyState = 0;
  bufferedAmount = 0;
  sent: any[] = [];
  onopen?: () => void;
  onmessage?: (event: {data:string}) => void;
  onclose?: (event: CloseEvent) => void;

  send(data:string) { this.sent.push(JSON.parse(data)); }
  receive(event:object) { this.onmessage!({data:JSON.stringify(event)}); }
  close() {
    this.readyState = 3;
    this.onclose?.(new CloseEvent('close', {code:1000, wasClean:true}));
  }
  input(itemId:string, transcript:string) {
    this.receive({type:'input-transcription-completed', itemId, transcript});
  }
  delegate(callId:string) {
    this.receive({type:'function-call-arguments-done', callId, name, arguments:'{}',responseId:callId});
  }
  outputs(callId:string) {
    return this.sent.filter(e => e.type === 'conversation-item-create' && e.item.callId === callId)
      .map(e => {
        expect(e.item).toMatchObject({type:'function-call-output', name});
        return JSON.parse(JSON.parse(e.item.output).result);
      });
  }
}

async function withGemini(run: (context: ReturnType<typeof setup> & {
  wire:Wire; events:any[]; stream:ReturnType<Realtime['stream']>;
}) => Promise<void>) {
  const fixture = setup();
  const {db, sessions, live} = fixture;
  const calls = new VoiceCalls(db, () => {});
  const events:any[] = [];
  const owner = (event:object) => { events.push(event); };
  const requests:Request[] = [];
  const sockets:Wire[] = [];
  const original = {fetch, WebSocket};
  Object.assign(globalThis, {
    fetch: async (url:string, init:RequestInit) => {
      requests.push(new Request(url, init));
      return Response.json({token:'synthetic-once'});
    },
    WebSocket: class extends Wire {
      constructor(url:string, protocols:string[]) {
        super();
        expect(url).toBe(endpoint+'?ai-model-id='+encodeURIComponent(model));
        expect(protocols).toEqual(['ai-gateway-realtime.v1','ai-gateway-auth.synthetic-once']);
        sockets.push(this);
      }
    },
  });
  // Leave the connector unset: Realtime must select the actual V4 Gemini adapter.
  const rt = new Realtime(calls, e => sessions.get(1).emit(e), {
    SECRETARY_REALTIME_MODEL:model, SECRETARY_REALTIME_ENDPOINT:endpoint,
    SECRETARY_REALTIME_KEY:'synthetic-key',
  }, undefined, live, new LiveChat(sessions, db));
  try {
    const cmd = {id:1, model, voice:'default', callId:crypto.randomUUID(), streamId:crypto.randomUUID()};
    expect((await rt.models(cmd)).models).toContainEqual({id:model, name:model, voices:['default']});
    calls.start(cmd, owner);
    await rt.start(cmd, owner);
    const stream = rt.stream(cmd, owner);
    stream.audio(Buffer.alloc(1200).toString('base64'));
    expect(requests).toHaveLength(0);
    const speech = Buffer.alloc(4800);
    for (let i=0; i<2400; i++) speech.writeInt16LE(Math.round(4000*Math.sin(i/15)), 2*i);
    stream.audio(speech.toString('base64'));
    await Bun.sleep(0);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('https://ai-gateway.vercel.sh/v1/realtime/client-secrets');
    expect(requests[0].method).toBe('POST');
    expect(await requests[0].json()).toEqual({model});
    expect(sockets).toHaveLength(1);
    const [wire] = sockets;
    wire.readyState = 1;
    wire.onopen!();
    expect(wire.sent[0]).toMatchObject({type:'session-update', config:{tools:[{name}]}});
    wire.receive({type:'session-created', raw:{setupComplete:{}}});
    const voiced = () => wire.sent.some(e => e.type === 'input-audio-append' &&
      Buffer.from(e.audio, 'base64').some(byte => byte !== 0));
    for (let i=0; i<50 && !voiced(); i++) await Bun.sleep(10);
    expect(voiced()).toBeTrue();
    await run({...fixture, wire, events, stream});
    expect(requests).toHaveLength(1);
    expect(sockets).toHaveLength(1);
  } finally {
    Object.assign(globalThis, original);
    rt.close(owner);
    calls.close(owner);
    db.close();
  }
}

test('Gemini V4: подтверждение, одно поручение и выдача результата только после предпросмотра', () =>
  withGemini(async ({wire, events, stream, calls:turns, live, db}) => {
    const proposals = () => events.filter(e => e.kind === 'proposal');
    const request = 'Поручи найти в истории обсуждение приложения Lampa';
    wire.input('u1','Поручи найти');
    wire.input('u1',request);
    wire.delegate('start');
    wire.delegate('start');
    expect(proposals()).toHaveLength(0);
    await Bun.sleep(2100);
    expect(proposals()).toHaveLength(1);
    const [offer] = proposals();
    expect(offer).toMatchObject({action:'start', handsFree:true, text:request});
    expect(turns).toHaveLength(0);
    expect(live.list()).toHaveLength(0);
    expect(wire.outputs('start')).toEqual([]);
    await stream.decision(offer);
    await expect(stream.decision(offer)).rejects.toThrow();
    wire.delegate('start');
    expect(live.list()).toHaveLength(1);
    const [{id:task}] = live.list();
    expect(wire.outputs('start')).toEqual([expect.objectContaining({task})]);
    expect(turns).toHaveLength(1);
    expect(turns[0].options.mcpRole).toBe('specialist');
    expect(turns[0].text).toContain(request);
    wire.receive({type:'audio-transcript-delta',responseId:'ack',delta:'Поручение принято.'});
    wire.receive({type:'response-done',responseId:'ack'});

    const result = 'Обсуждение не найдено.';
    turns[0].options.onEvent({type:'result',result});
    turns[0].finish(true);
    await Bun.sleep(0);
    expect(turns[1].options.mcpRole).toBe('secretary');
    turns[1].finish(true);
    await Bun.sleep(0);
    wire.input('u2','Статус поручения номер '+task);
    wire.delegate('status');
    expect(proposals()).toHaveLength(2);
    const check = proposals()[1];
    expect(check).toMatchObject({action:'status',task});
    expect(wire.outputs('status')).toEqual([]);
    await stream.decision(check);
    expect(proposals()).toHaveLength(3);
    const preview = proposals()[2];
    expect(preview).toMatchObject({action:'status',task});
    expect(preview.token).not.toBe(check.token);
    expect(preview.preview).toContain(result);
    await expect(stream.decision(check)).rejects.toThrow();
    expect(wire.outputs('status')).toEqual([]);
    expect(JSON.stringify(wire.sent)).not.toContain(result);
    await stream.decision(preview);
    await expect(stream.decision(preview)).rejects.toThrow();
    expect(wire.outputs('status')).toEqual([{read_verbatim:result}]);
    expect(db.query("SELECT task FROM live_task_requests WHERE action='start'").all()).toEqual([{task}]);
    expect(turns.filter(t => t.options.mcpRole === 'specialist')).toHaveLength(1);

    const audio = (responseId:string) => wire.receive({type:'audio-delta',responseId,
      itemId:'out-'+responseId,delta:Buffer.alloc(960).toString('base64')});
    const played = () => events.filter(e => e.kind === 'liveAudio').length;
    wire.receive({type:'audio-transcript-delta',responseId:'status',delta:result.slice(0,7)});
    audio('status');
    expect(played()).toBe(0);
    wire.receive({type:'audio-delta',responseId:'answer',delta:Buffer.alloc(960,10).toString('base64')});
    expect(played()).toBe(0);
    wire.receive({type:'audio-transcript-delta',responseId:'answer',delta:result.slice(7)});
    await Bun.sleep(780);
    expect(played()).toBe(1);
    wire.receive({type:'speech-started'});
    expect(events.at(-1).kind).toBe('interrupted');
    audio('answer');
    expect(played()).toBe(1);
    wire.input('u3','Как настроение?');
    audio('next');
    expect(played()).toBe(2);
    expect(proposals()).toHaveLength(3);
    expect(live.list()).toHaveLength(1);
  }));

test('Gemini V4: отзыв функции до принятия блокирует старое подтверждение и повтор вызова', () =>
  withGemini(async ({wire, events, stream, calls:turns, live}) => {
    wire.input('u1','Поручи проверить расписание');
    wire.delegate('withdrawn');
    const offer = events.at(-1);
    expect(offer).toMatchObject({kind:'proposal',action:'secretary'});
    wire.receive({type:'custom',rawType:'toolCallCancellation',raw:{toolCallCancellation:{ids:['withdrawn']}}});
    expect(events.at(-1)).toMatchObject({kind:'dismiss',token:offer.token});
    await expect(stream.decision(offer)).rejects.toThrow();
    wire.delegate('withdrawn');
    expect(events.filter(e => e.kind === 'proposal')).toHaveLength(1);
    expect(wire.outputs('withdrawn')).toEqual([]);
    expect(turns).toHaveLength(0);
    expect(live.list()).toHaveLength(0);
  }));

test('Уточнение ASR до паузы отзывает неподтверждённое поручение Gemini', () =>
  withGemini(async ({wire,events,live}) => {
    wire.input('u1','Поручи проверить сумму');
    wire.delegate('start');
    wire.input('u1','Поручи проверить сумму нет не поручай');
    await Bun.sleep(2100);
    expect(events.some(e=>e.kind==='proposal')).toBeFalse();
    expect(live.list()).toHaveLength(0);
    const replies=wire.sent.filter(e=>e.type==='conversation-item-create' && e.item.callId==='start');
    expect(replies).toHaveLength(1);
    expect(JSON.parse(replies[0].item.output).result).toContain('не выполнялось');
  }));

test('Gemini продолжает незавершённое поручение по тому же itemId один раз',()=>withGemini(async({wire,events,live})=>{
  wire.input('u1','Поручи.');
  wire.delegate('partial');
  wire.input('u1','Поручи. Проверить статус проекта Lampa');
  wire.delegate('partial');
  // Keep the full duplicate detection window even if the first proposal arrives early.
  const start = performance.now();
  while (performance.now() - start < 7000) {
    if (performance.now() - start >= 4000 && events.some(e => e.kind === "proposal")) break;
    await Bun.sleep(20);
  }
  await Bun.sleep(200);
  expect(events.filter(e=>e.kind==='proposal')).toMatchObject([{handsFree:true,text:'Поручи Проверить статус проекта Lampa'}]);
  expect(live.list()).toHaveLength(0);
}), 10000);
