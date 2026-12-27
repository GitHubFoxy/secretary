import { expect, test } from 'bun:test';
import { VoiceCalls } from './calls';
import { LiveChat } from './live-chat';
import { Realtime } from './realtime';
import { taskFixture } from './test-fixtures/task-fixture';
import { VoiceProviders } from './voice-providers';

const setup = taskFixture();
const routes = [
  ['openai', 'gpt-realtime'],
  ['openai', 'gpt-realtime','piper'],
  ['openai', 'gpt-realtime','abort'],
  ['openai', 'gpt-realtime-mini'],
  ['host', 'openai/gpt-realtime-mini'],
  ['livekit', 'openai/gpt-realtime-2.1'],
  ['livekit', 'openai/gpt-realtime-2.1-mini'],
] as const;

for (const [provider, model, fallback] of routes) test(`Native ${provider} ${model} ${fallback ?? ''}: ASR → подтверждение → Specialist → предпросмотр → ответ`, async () => {
  const { db, folder, sessions, live, calls: turns } = setup();
  const calls = new VoiceCalls(db, () => {});
  const catalog = (async () => Response.json({
    data: [model, 'gpt-4o-mini-transcribe'].map(id => ({id})),
  })) as typeof fetch;
  const accounts = new VoiceProviders(folder, () => calls.busy, catalog);
  const env = provider === 'host' ? {
    SECRETARY_REALTIME_MODEL: model,
    SECRETARY_REALTIME_ENDPOINT: 'wss://gateway.invalid/v1/realtime',
    SECRETARY_REALTIME_KEY: 'synthetic',
  } : {};
  const frames: any[] = [], events: any[] = [];
  const owner = (event: object) => { events.push(event); };
  const ws = {
    readyState: 1, bufferedAmount: 0,
    send(data: string) { frames.push(JSON.parse(data)); },
    close() {},
  } as unknown as WebSocket;
  const local:string[]=[];
  const reader=fallback ? async(text:string)=>{
    local.push(text);
    return Buffer.alloc(2400,33);
  } : null;
  const rt = new Realtime(calls, e => sessions.get(1).emit(e), env, url => {
    expect(url.searchParams.get('model')).toBe(model);
    return ws;
  }, live, new LiveChat(sessions, db), accounts.cascade, undefined, accounts, reader);
  const receive = (type: string, fields = {}) =>
    ws.onmessage!(new MessageEvent('message', {data: JSON.stringify({type, ...fields})}));
  const creates = () => frames.filter(f => f.type === 'response.create' && !f.response?.tools);
  const proposals = () => events.filter(e => e.kind === 'proposal');
  const pcm = Buffer.alloc(4800, 12).toString('base64');
  try {
    if (provider !== 'host') {
      const account = {id: 1, provider};
      const {revision} = await accounts.command({...account, action:'status'});
      const credentials = provider === 'livekit'
        ? {key:'API'+'x'.repeat(16), secret:'y'.repeat(40)}
        : {key:'sk-'+'x'.repeat(32)};
      await accounts.command({...account, action:'connect', revision, ...credentials});
    }
    const selected = (await rt.models({id:1})).models.find(m => m.name === model);
    expect(selected).toBeDefined();
    const cmd = {id:1, model:selected!.id, voice:'marin', callId:crypto.randomUUID(), streamId:crypto.randomUUID()};
    calls.start(cmd, owner);
    const pending = rt.start(cmd, owner);
    ws.onopen!(new Event('open'));
    receive('session.updated', {session:{model, audio:{output:{voice:cmd.voice}}}});
    await pending;
    const stream = rt.stream(cmd, owner);

    function speak(transcript: string) {
      const id = crypto.randomUUID();
      const before = frames.length;
      stream.audio(pcm, id);
      stream.commit(id);
      expect(frames.slice(before, before + 2).map(f => f.type)).toEqual([
        'input_audio_buffer.append', 'input_audio_buffer.commit',
      ]);
      receive('input_audio_buffer.committed', {item_id:id});
      receive('conversation.item.input_audio_transcription.completed', {item_id:id, transcript});
      if (frames.at(-1)?.response?.tools) {
        expect(frames.at(-1).response.tool_choice).toBe('required');
        receive('response.created',{response:{id:'fn-'+id}});
        const beforeAudio=events.length;
        receive('response.output_audio.delta',{response_id:'fn-'+id,item_id:'commentary',delta:pcm});
        expect(events.slice(beforeAudio).some(e=>e.kind==='audio')).toBeFalse();
        receive('response.done',{response:{id:'fn-'+id,status:'completed',output:[
          {type:'message',role:'assistant'},
          {type:'function_call',name:'delegate_to_secretary',arguments:'{}',call_id:'tool-'+id},
        ]}});
      }
      return id;
    }

    function answer(id: string, transcript: string) {
      receive('response.created', {response:{id}});
      receive('response.output_audio.delta', {response_id:id, item_id:'out-'+id, delta:pcm});
      receive('response.output_audio_transcript.done', {response_id:id, transcript});
      if (transcript==='У меня нет данных')
        receive('response.output_text.done',{response_id:id,text:'Проверено, сумма равна четырём.'});
      receive('response.done', {response:{id, status:'completed'}});
      if (fallback && transcript==='У меня нет данных') return;
      expect(events.at(-1)).toMatchObject({kind:'done', turnId:id});
      stream.played(id);
    }

    const request = provider==='livekit' ? 'Поручи проверить статус проекта Lampa' : 'Поручи проверить сумму два плюс два';
    const start = speak(request);
    expect(creates()).toHaveLength(0);
    expect(proposals()).toHaveLength(1);
    const offer = proposals()[0];
    expect(offer).toMatchObject({action:'start', handsFree:true, text:request});
    expect(live.list()).toHaveLength(0);
    expect(turns).toHaveLength(0);
    await stream.decision(offer);
    await expect(stream.decision(offer)).rejects.toThrow();
    expect(live.list()).toHaveLength(1);
    const [{id:task}] = live.list();
    expect(turns).toHaveLength(1);
    expect(turns[0].options.mcpRole).toBe('specialist');
    expect(turns[0].text).toContain(request);
    expect(creates()).toHaveLength(1);
    expect(creates()[0].response.instructions).toContain('Передал.');
    expect(events.some(e=>e.kind==='task' && e.message.includes('№'+task))).toBeTrue();
    if (frames.some(f=>f.response?.tools)) receive('response.created',{response:{id:'fn-'+start}});
    answer(start, 'Передал.');

    const result = provider==='livekit' ? 'Проект на этапе проверки.' : 'Проверено, сумма равна четырём.';
    turns[0].options.onEvent({type:'result', result});
    turns[0].finish(true);
    await Bun.sleep(0);
    expect(turns[1].options.mcpRole).toBe('secretary');
    turns[1].finish(true);
    await Bun.sleep(0);

    const status = speak('Статус поручения номер '+task);
    expect(proposals()).toHaveLength(2);
    const check = proposals()[1];
    expect(check).toMatchObject({action:'status', task});
    expect(creates()).toHaveLength(1);
    await stream.decision(check);
    expect(proposals()).toHaveLength(3);
    const preview = proposals()[2];
    expect(preview).toMatchObject({action:'status', task});
    expect(preview.token).not.toBe(check.token);
    expect(preview.preview).toContain(result);
    await expect(stream.decision(check)).rejects.toThrow();
    expect(creates()).toHaveLength(1);
    expect(JSON.stringify(frames)).not.toContain(result);
    await stream.decision(preview);
    await expect(stream.decision(preview)).rejects.toThrow();
    expect(creates()).toHaveLength(2);
    expect(creates()[1].response.instructions).toContain(result);
    if (provider!=='host') {
      const outputs=frames.filter(f=>f.item?.type==='function_call_output');
      expect(outputs.map(f=>f.item.call_id)).toEqual(['tool-'+start,'tool-'+status]);
      expect(JSON.parse(outputs[1].item.output)).toEqual({read_verbatim:result});
    }
    const beforeResult=events.length;
    const mismatch=provider==='openai';
    answer(status, mismatch ? (model==='gpt-realtime' ? 'У меня нет данных' : 'Ответ неверен. '+result) : result);
    if (fallback) {
      if (fallback==='abort') stream.cancel(0,status);
      await Bun.sleep(0);
      expect(local).toEqual([result]);
      const audio=events.slice(beforeResult).filter(e=>e.kind==='audio');
      expect(audio.map(e=>e.audio)).toEqual(fallback==='abort' ? [] : [Buffer.alloc(2400,33).toString('base64')]);
      expect(events.slice(beforeResult).filter(e=>e.kind==='done')).toHaveLength(1);
      expect(creates()).toHaveLength(2);
      return;
    }
    const playback=events.slice(beforeResult);
    expect(playback.filter(e=>e.kind==='audio')).toHaveLength(mismatch ? 0 : 1);
    if (mismatch) expect(playback.some(e=>e.kind==='task' && e.message.includes('не совпала'))).toBeTrue();

    const chat = speak('Привет, как настроение?');
    expect(creates()).toHaveLength(3);
    expect(JSON.stringify(creates()[2])).not.toContain(result);
    answer(chat, 'Всё хорошо.');

    const interrupted = speak('Расскажи шутку');
    expect(creates()).toHaveLength(4);
    receive('response.created', {response:{id:interrupted}});
    stream.cancel(0, interrupted);
    expect(frames.at(-1)).toMatchObject({type:'response.cancel', response_id:interrupted});
    const before = events.length;
    receive('response.output_audio.delta', {response_id:interrupted, item_id:'late', delta:pcm});
    receive('response.done', {response:{id:interrupted, status:'cancelled'}});
    expect(events.slice(before).some(e => e.kind === 'audio')).toBeFalse();
    expect(proposals()).toHaveLength(3);
    expect(turns.filter(t => t.options.mcpRole === 'specialist')).toHaveLength(1);
    expect(live.list()).toHaveLength(1);
    const refused=speak('Секретарь, не запускай поиск.');
    expect(events.at(-1)).toMatchObject({kind:'done',turnId:refused});
    expect(proposals()).toHaveLength(3);
    expect(creates()).toHaveLength(4);
    const aborted=speak(request);
    const unconfirmed=proposals().at(-1);
    stream.cancel(0,aborted);
    await expect(stream.decision(unconfirmed)).rejects.toThrow();
    const rejected=speak('Запусти в фоне проверку суммы');
    const dismissed=proposals().at(-1);
    const count=creates().length;
    await stream.decision({...dismissed,action:'reject'});
    await expect(stream.decision(dismissed)).rejects.toThrow();
    const mark=events.length;
    expect(events.at(-1)).toMatchObject({kind:'done',turnId:rejected});
    receive('response.created',{response:{id:'false'}});
    receive('response.output_audio.delta',{response_id:'false',item_id:'lie',delta:pcm});
    receive('response.output_audio_transcript.done',{response_id:'false',transcript:'Поручение выполнено.'});
    receive('response.done',{response:{id:'false',status:'completed'}});
    expect(events.slice(mark).some(e=>e.kind==='audio')).toBeFalse();
    const next=speak('Как дела?');
    expect(creates()).toHaveLength(count+1);
    if (frames.some(f=>f.response?.tools)) receive('response.created',{response:{id:'fn-'+rejected}});
    answer(next,'Хорошо.');
    const late=crypto.randomUUID();
    stream.audio(pcm,late);
    stream.commit(late);
    receive('input_audio_buffer.committed',{item_id:start});
    receive('conversation.item.input_audio_transcription.completed',{item_id:start,transcript:request});
    receive('input_audio_buffer.committed',{item_id:late});
    stream.cancel(0,late);
    receive('conversation.item.input_audio_transcription.completed',{item_id:late,transcript:request});
    expect(proposals()).toHaveLength(5);
    expect(live.list()).toHaveLength(1);
  } finally {
    rt.close(owner);
    calls.close(owner);
    db.close();
  }
});

test('Gemini не предлагается на обычном шлюзе протокола OpenAI Realtime', async () => {
  const {db} = setup();
  const rt = new Realtime(new VoiceCalls(db, () => {}), () => {}, {
    SECRETARY_REALTIME_MODEL:'google/gemini-live-1',
    SECRETARY_REALTIME_ENDPOINT:'wss://gateway.invalid/v1/realtime',
    SECRETARY_REALTIME_KEY:'synthetic',
  });
  expect((await rt.models({id:1})).models).toHaveLength(0);
});

test('Vercel: отдельный каталог, прежняя настройка сохраняется, ключ не выдаётся', async()=>{
  const {db,live}=setup();
  const rt=new Realtime(new VoiceCalls(db,()=>{}),()=>{},{
    SECRETARY_REALTIME_MODEL:'old',SECRETARY_REALTIME_ENDPOINT:'wss://example.invalid/realtime',
    SECRETARY_REALTIME_KEY:'synthetic-old',SECRETARY_VERCEL_VOICE_KEY:'synthetic-new',
  },undefined,live);
  const {models}=await rt.models({id:1});
  expect(models.map(m=>m.id)).toEqual(['old','voice-vercel/openai/gpt-live-1','voice-vercel/google/gemini-live-1','voice-vercel/openai/gpt-realtime-mini']);
  expect(JSON.stringify(models)).not.toContain('synthetic');
  await expect(rt.models({id:2})).rejects.toThrow();
});

test('Сохранённый Vercel-маршрут нельзя подменить настройкой Host',async()=>{
  const {db,live}=setup();
  const rt=new Realtime(new VoiceCalls(db,()=>{}),()=>{},{
    SECRETARY_REALTIME_MODEL:'voice-vercel/openai/gpt-realtime-mini',
    SECRETARY_REALTIME_ENDPOINT:'wss://example.invalid/realtime',
    SECRETARY_REALTIME_KEY:'synthetic',
  },undefined,live);
  expect((await rt.models({id:1})).models).toHaveLength(0);
});
