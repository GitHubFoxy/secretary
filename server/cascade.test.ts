import { dictationChat } from './test-fixtures/dictation';
import type { LiveChat } from './live-chat';
import { generateCloud } from './cloud-llm';
import { voiceEnv } from './voice-env';
import { expect, spyOn, test } from 'bun:test';
import { openDatabase, writeEvent } from './database';
import { VoiceCalls } from './calls';
import { Realtime } from './realtime';
import { liveTestClock } from './test-fixtures/live-test-clock';
import type { Providers } from './cascade';
import type { LiveTasks } from './live-tasks';

const packet = Buffer.alloc(1200,5).toString('base64');
const tick = () => Bun.sleep(0);

function setup(overrides:Partial<Providers>={},chat?:LiveChat,status='running') {
  const db = openDatabase(':memory:');
  const calls = new VoiceCalls(db,()=>{});
  const events:any[] = [], requests:any[] = [], spoken:string[] = [], packets:string[] = [];
  let opened = 0, stopped = 0;
  const owner = (e:object)=>{ events.push(e); };
  const providers:Providers = {
    catalog:()=>({asr:[{id:'asr',name:'ASR'}],tts:[{id:'tts',name:'TTS',voices:['a']}],llm:[{id:'llm',name:'LLM'}]}),
    openAsr() {
      opened++;
      return {ready:Promise.resolve(),audio:p=>packets.push(p),finish:async()=>'Как дела?',stop(){stopped++;}};
    },
    async generateCloud(_,messages,_signal,delta) {
      requests.push(messages);
      delta('Всё '); delta('хорошо.');
      return 'answer';
    },
    async speakCloud(_,voice,text,_signal,emit) { spoken.push(text); emit(packet); },
    ...overrides,
  };
  const cmd = {id:1,callId:crypto.randomUUID(),streamId:crypto.randomUUID(),
    model:{mode:'cascade' as const,asr:'asr',tts:'tts',llm:'llm'},voice:'a'};
  const tasks = {list:()=>[{id:77}],run:async()=>({task:77,status})} as unknown as LiveTasks;
  const rt = new Realtime(calls,e=>writeEvent(db,1,e),{},()=>{throw new Error('unexpected native');},tasks,chat,providers);
  calls.start(cmd,owner);
  const start = () => {
    rt.start(cmd,owner);
    return rt.stream(cmd,owner);
  };
  return {rt,cmd,calls,events,owner,spoken,requests,packets,start,counts:()=>[opened,stopped],
    close(){rt.close(owner);calls.close(owner);db.close();}};
}

test('облачный звонок без сети при старте и отчётах, ответ только в карточке после воспроизведения', async()=>{
  const f = setup();
  try {
    expect(()=>f.rt.start({...f.cmd,voice:'unknown'},f.owner)).toThrow();
    expect(()=>f.rt.start({...f.cmd,model:{...f.cmd.model,llm:'local'}},f.owner)).toThrow();
    const s = f.start();
    expect(()=>f.rt.stream(f.cmd,()=>{})).toThrow();
    expect(()=>f.start()).toThrow();
    f.rt.progress(77,'idle');
    expect(f.counts()).toEqual([0,0]);
    expect(f.spoken).toEqual([]);
    const id = crypto.randomUUID();
    s.audio(packet); s.commit(id); s.commit(id);
    await tick();
    expect(f.packets).toEqual([packet]);
    expect(f.counts()).toEqual([1,1]);
    expect(f.spoken).toEqual(['Всё хорошо.']);
    expect(f.events.at(-1)).toMatchObject({kind:'done',turnId:id});
    s.played('wrong');
    expect(f.calls.transcript(f.cmd).messages).toHaveLength(1);
    s.played(id); s.played(id);
    expect(f.calls.transcript(f.cmd).messages.map(m=>m.text)).toEqual(['Как дела?','Всё хорошо.']);
    s.audio(packet); s.commit(crypto.randomUUID());
    await tick();
    expect(f.requests[1].slice(1).map((m:any)=>m.content)).toEqual(['Как дела?','Всё хорошо.','Как дела?']);
  } finally {f.close();}
});

test('сброс незаконченной реплики не отправляет её и сохраняет контекст звонка', async()=>{
  const f = setup();
  try {
    const s = f.start();
    if (!('discardInput' in s)) throw new Error('Нет сброса ASR');
    const id = crypto.randomUUID();
    s.audio(packet); s.commit(id); await tick(); s.played(id);
    const long = crypto.randomUUID();
    s.audio(packet,long);
    s.discardInput(long);
    expect(f.counts()).toEqual([2,2]);
    expect(f.requests).toHaveLength(1);
    const next = crypto.randomUUID();
    s.audio(packet,next);
    s.discardInput(long);
    s.audio(packet,long);
    s.commit(long);
    s.commit(next); await tick();
    expect(f.requests[1].slice(1).map((m:any)=>m.content)).toEqual(['Как дела?','Всё хорошо.','Как дела?']);
  } finally {f.close();}
});

test('прерванная генерация и поздние события прежней модели не попадают в новый поток',async()=>{
  const wait = Promise.withResolvers<void>();
  let old:AbortSignal|undefined;
  const f = setup({async generateCloud(_,messages,signal,delta){
    old = signal; await wait.promise; delta('Поздний ответ'); return 'answer';
  }});
  try {
    const s = f.start();
    const id = crypto.randomUUID();
    s.audio(packet); s.commit(id);
    await tick();
    s.cancel(0,id);
    expect(old?.aborted).toBeTrue();
    s.close();
    const previous = {...f.cmd};
    f.cmd.streamId = crypto.randomUUID();
    f.start();
    expect(()=>f.rt.stream(previous,f.owner)).toThrow();
    wait.resolve(); await tick();
    expect(f.spoken).toEqual([]);
    expect(f.calls.transcript(f.cmd).messages).toHaveLength(1);
  } finally { f.close(); }
});

test('потеря клиента закрывает распознавание до готовности, истечение таймера не перезапускает его',()=>{
  const clock = liveTestClock();
  const f = setup();
  try {
    f.start().audio(packet);
    f.rt.close(f.owner);
    f.cmd.streamId = crypto.randomUUID();
    f.start().audio(packet);
    clock.advance(5001);
    expect(f.events.at(-1)).toMatchObject({kind:'error',closed:true});
    clock.advance(60000);
    expect(f.counts()).toEqual([2,2]);
  } finally { clock.restore(); f.close(); }
});

test('предпрослушивание только по явной команде с доступным голосом',async()=>{
  const f = setup();
  try {
    f.rt.catalog(f.cmd);
    expect(f.spoken).toEqual([]);
    await expect(f.rt.preview({id:1,tts:'tts',voice:'x'},f.owner)).rejects.toThrow();
    expect(await f.rt.preview({id:1,tts:'tts',voice:'a'},f.owner)).toEqual({audio:packet});
    expect(f.spoken).toHaveLength(1);
    expect(f.counts()).toEqual([0,0]);
  } finally { f.close(); }
});

test('смена модели в том же звонке не позволяет повторно принять реплику',async()=>{
  const f = setup();
  try {
    const id = crypto.randomUUID();
    const first = f.start();
    first.audio(packet); first.commit(id); await tick();
    first.played(id); first.close();
    f.cmd.streamId = crypto.randomUUID();
    const next = f.start();
    next.audio(packet,id); next.commit(id); await tick();
    expect(f.requests).toHaveLength(1);
    expect(f.counts()).toEqual([1,1]);
    next.audio(packet); next.commit(crypto.randomUUID()); await tick();
    expect(f.requests[1]).toHaveLength(2);
  } finally {f.close();}
});

for (const split of [false, true]) test('Cascade не подтверждает действие до согласия, текст и delegate ' +
  (split ? 'в разных событиях SSE' : 'в одном событии SSE'), async () => {
  const model = 'google/gemini-3.5-flash-lite';
  const event = (delta:object, finish_reason:string|null) => 'data: ' + JSON.stringify({
    model, choices:[{index:0, delta, finish_reason}],
  }) + '\n\n';
  const text = {content:'Уже отправил.'};
  const tool = {tool_calls:[{index:0, type:'function', function:{name:'delegate', arguments:'{}'}}]};
  const body = split ? event(text,null) + event(tool,'tool_calls') : event({...text,...tool},'tool_calls');
  const f = setup({
    openAsr:()=>({ready:Promise.resolve(),audio(){},stop(){},finish:async()=>'Прочитай отчёт'}),
    generateCloud:(_,messages,signal,delta)=>generateCloud(model,messages,signal,delta),
  }, {threads:()=>[]} as unknown as LiveChat);
  const original = {...voiceEnv};
  const request = spyOn(globalThis,'fetch').mockImplementation(async()=>new Response(body + 'data: [DONE]\n\n',
    {headers:{'Content-Type':'text/event-stream'}}));
  try {
    Object.assign(voiceEnv, {SECRETARY_CALL_KEY:'fake', SECRETARY_CALL_MODELS:model,
      SECRETARY_CALL_ENDPOINT:'https://openrouter.ai/api/v1/chat/completions'});
    const s = f.start();
    const id = crypto.randomUUID();
    s.audio(packet); s.commit(id);
    await tick();
    expect(request).toHaveBeenCalledTimes(1);
    expect(f.events.filter(e=>e.kind==='proposal').map(e=>e.action)).toEqual(['report']);
    expect(f.spoken).toEqual([]);
    s.played(id);
    expect(f.calls.transcript(f.cmd).messages.map(m=>m.text)).toEqual(['Прочитай отчёт']);
  } finally {
    request.mockRestore();
    Object.assign(voiceEnv,original);
    f.close();
  }
});

test('Cascade читает только явно запрошенный отчёт после сверки предпросмотра, без служебного заголовка',async()=>{
  const chat = {threads:()=>[],read:()=>'Отчёт #43: Файл сохранён.'} as unknown as LiveChat;
  const f = setup({
    openAsr:()=>({ready:Promise.resolve(),audio(){},stop(){},finish:async()=>'Прочитай отчёт'}),
    async generateCloud(_,__,___,delta){delta('Предварительная фраза'); return 'delegate';},
  }, chat);
  try {
    const s = f.start();
    s.audio(packet); s.commit(crypto.randomUUID()); await tick();
    const approve = async()=>{
      const proposal = f.events.findLast(e=>e.kind==='proposal');
      expect(proposal.action).toBe('report');
      await s.decision({token:proposal.token,action:'report',task:proposal.task,text:''});
    };
    await approve();
    expect(f.spoken).toEqual([]);
    await approve();
    expect(f.spoken).toEqual(['Файл сохранён.']);
  } finally {f.close();}
});

for (const limit of ['время', 'объём']) test('лимит ASR отклоняет только длинную реплику, ' + limit,async()=>{
  const f = setup();
  const clock = liveTestClock();
  try {
    const s = f.start();
    s.audio(packet);
    await Promise.resolve();
    if (limit === 'время') {
      for(let i=0;i<14;i++) { clock.advance(4000); s.audio(packet); }
      clock.advance(4000);
    } else {
      const second = Buffer.alloc(48000).toString('base64');
      for(let i=0;i<60;i++) s.audio(second);
      expect(f.packets).toHaveLength(60);
    }
    expect(f.counts()).toEqual([1,1]);
    s.audio(packet);
    const id = crypto.randomUUID();
    s.commit(id);
    expect(f.events.at(-1)).toMatchObject({kind:'done',turnId:id});
    expect(f.counts()).toEqual([1,1]);
    expect(f.requests).toEqual([]);
    clock.restore();
    s.audio(packet); s.commit(crypto.randomUUID()); await tick();
    expect(f.spoken).toEqual(['Всё хорошо.']);
  } finally {clock.restore(); f.close();}
});

for (const [action,status,expected] of [
  ['reject','', 'Запрос отклонён владельцем.'],
  ['start','running','Поручение №77 · в работе'],
  ['cancel','cancelled','Поручение №77 · отменено'],
  ['status','blocked','Поручение №77 · заблокировано'],
  ['status','running','Поручение №77 · в работе'],
]) test('Cascade один раз сохраняет результат решения: '+action+' '+status,async()=>{
  const f = setup({async generateCloud(){return 'delegate';}},undefined,status);
  try {
    const s = f.start();
    s.audio(packet); s.commit(crypto.randomUUID()); await tick();
    const decide = async()=>{
      const proposal = f.events.findLast(e=>e.kind==='proposal');
      await s.decision({token:proposal.token,action,task:77,text:'Проверить'});
    };
    await decide();
    if (action === 'status') await decide();
    await tick();
    const id = f.events.findLast(e=>e.kind==='answer').turnId;
    if (status === 'blocked') s.cancel(0,id);
    s.played(id); s.played(id);
    expect(f.calls.transcript(f.cmd).messages.map(m=>m.text)).toEqual(['Как дела?',expected]);
    expect(f.spoken).toEqual([action==='start' && status==='running' ? 'Передал.' : expected]);
    f.rt.progress(77,'idle');
    expect(f.spoken).toHaveLength(1);
  } finally {f.close();}
});

for (const split of [false,true]) test('Cascade диктует без LLM, две реплики='+split,async()=>{
  const target = dictationChat();
  const lines = split ? ['Передай в чат.', 'Привет!'] : ['Передай в чат: Привет!'];
  const f = setup({openAsr:()=>({ready:Promise.resolve(),audio(){},stop(){},finish:async()=>lines.shift()!})},target.chat);
  try {
    const s = f.start();
    let previous:string|undefined;
    while (lines.length) {
      const id = crypto.randomUUID();
      s.audio(packet,id);
      if (previous) s.commit(previous);
      s.commit(id);
      previous = id;
      await tick();
      expect(f.requests).toEqual([]);
      if (lines.length) expect(f.events.some(e=>e.kind==='proposal')).toBe(false);
    }
    const proposals = f.events.filter(e=>e.kind==='proposal');
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({action:'secretary',text:'Привет!'});
    expect(target.sent).toEqual([]);
    const decision = {...proposals[0],thread:1};
    await s.decision(decision);
    await expect(s.decision(decision)).rejects.toThrow();
    await tick();
    expect(target.sent).toEqual(['Привет!']);
  } finally { f.close(); target.close(); }
});

test('явное информационное поручение не зависит от решения облачной LLM',async()=>{
  const f=setup({openAsr:()=>({ready:Promise.resolve(),audio(){},stop(){},finish:async()=>'Поручи проверить статус проекта Lampa'})});
  try {
    const s=f.start();
    s.audio(packet); s.commit(crypto.randomUUID());
    await tick();
    expect(f.requests).toHaveLength(0);
    expect(f.events.filter(e=>e.kind==='proposal')).toMatchObject([{handsFree:true,action:'start'}]);
  } finally {f.close();}
});

test('Cascade уточняет обрывок без облачного решения и принимает полное продолжение',async()=>{
  const lines=['Поручи.','Проверить статус проекта Lampa'];
  const f=setup({openAsr:()=>({ready:Promise.resolve(),audio(){},stop(){},finish:async()=>lines.shift()!})});
  try {
    const s=f.start();
    const id=crypto.randomUUID();
    s.audio(packet);s.commit(id);await tick();
    expect(f.spoken).toEqual(['Что именно поручить?']);
    expect(f.events.some(e=>e.kind==='proposal')).toBeFalse();
    s.played(id);
    s.audio(packet);s.commit(crypto.randomUUID());await tick();
    expect(f.events.filter(e=>e.kind==='proposal')).toMatchObject([{handsFree:true,action:'start'}]);
    expect(f.requests).toHaveLength(0);
  } finally {f.close();}
});
