import { test, expect } from 'bun:test';
import { realtimeCall, voiceInput } from './realtime-call.js';
import { realtimeTransport } from './realtime-transport.js';

const silence = new Float32Array(600);
const speech = silence.map((_, i) => 0.1 * Math.sin(2 * Math.PI * i / 120));

function mock(model = 'model') {
  const packetIds = [], turns = [], played = [], sent = [], cancelled = [], sources = [], updates = [], errors = [];
  let receive, commits = 0;
  const api = {
    async start(model, voice, callback) { receive = callback; },
    audio(data,id) { packetIds.push(id); sent.push(atob(data)); },
    commit(id) { turns.push(id); commits++; },
    played(id) { played.push(id); },
    cancel(ms) { cancelled.push(ms); },
    stop() {},
  };
  const context = {
    currentTime:0,
    createBuffer(channels, length, rate) {
      expect([channels, rate]).toEqual([1, 24000]);
      const samples = new Float32Array(length);
      return {duration:length / rate, getChannelData:() => samples};
    },
    createBufferSource() {
      const source = {connect() {}, start(at, offset) { this.at = at; this.offset = offset; }, stop() { this.stopped = true; }};
      sources.push(source);
      return source;
    },
  };
  const call = realtimeCall(api, context, change => updates.push(change), error => errors.push(error));
  call.start(model, 'voice');
  const feed = (frame, count) => { for (let i = 0; i < count; i++) call.frame(frame); };
  return {packetIds, turns, played, call, sent, cancelled, sources, updates, context, receive, feed, errors, get commits() { return commits; }};
}

test('PCM16 LE сохраняет тихое начало до подтверждения речи после короткой паузы', () => {
  const m = mock();
  const quiet = speech.map(x => x / 32);
  m.feed(silence, 60);
  m.feed(quiet, 26);
  m.feed(speech, 11);
  m.feed(silence, 17);
  expect(m.sent).toHaveLength(0);
  m.feed(speech, 1);
  const pcm = new Int16Array(quiet.map(x => Math.round(x * 32768)));
  const prefix = String.fromCharCode(...new Uint8Array(pcm.buffer));
  expect(m.sent).toHaveLength(55);
  expect(m.sent.slice(0, 26)).toEqual(Array(26).fill(prefix));
  expect(m.sent[26].slice(60, 62)).toBe('\xcd\x0c');
  m.feed(silence, 31);
  expect(m.commits).toBe(0);
  m.feed(silence, 60);
  expect(m.commits).toBe(1);
  expect(m.sent).toHaveLength(55 + 32);
});

test('done оставляет очередь звука, эхо не перебивает, cancel учитывает только прослушанное', () => {
  const m = mock();
  m.feed(speech, 16);
  m.feed(silence, 32);
  const audio = btoa('\0\xc0'.repeat(24000));
  m.receive({kind:'audio', audio});
  m.receive({kind:'audio', audio});
  m.receive({kind:'done'});
  expect(m.sources.map(s => s.at)).toEqual([0, 1]);
  expect(m.sources[0].buffer.getChannelData(0)[0]).toBe(-0.5);
  expect(m.updates.filter(u => u.latency)).toHaveLength(1);
  m.feed(speech.map(x => x / 5), 16);
  m.context.currentTime = 0.55;
  m.feed(speech, 9);
  expect(m.cancelled).toEqual([]);
  m.context.currentTime = 0.65;
  m.feed(speech, 1);
  expect(m.cancelled).toEqual([550]);
  expect(m.sources.every(s => s.stopped)).toBe(true);
  m.feed(silence, 32);
  expect(m.commits).toBe(2);
});

test('сброс микрофона очищает преролл, после остановки старые события игнорируются', () => {
  const m = mock();
  m.feed(speech, 10);
  m.call.resetInput();
  m.feed(speech, 12);
  expect(m.sent).toHaveLength(12);
  m.feed(silence, 32);
  m.call.stop();
  m.receive({kind:'audio', audio:'AAAA'});
  m.receive({kind:'error', message:'late'});
  m.feed(speech, 16);
  expect(m.sources).toHaveLength(0);
  expect(m.errors).toEqual([]);
  expect(m.sent).toHaveLength(44);
});

test('после commit и переподключения новый ход не получает старые кадры', () => {
  const m = mock();
  m.feed(speech, 12);
  m.feed(silence, 32);
  expect(m.commits).toBe(1);
  const previous = m.sent.length;
  m.feed(speech, 12);
  expect(m.sent).toHaveLength(previous + 12);
  m.feed(silence, 32);
  expect(m.commits).toBe(2);

  m.feed(speech, 11);
  m.call.stop();
  const next = mock();
  next.feed(speech, 11);
  expect(next.sent).toHaveLength(0);
  next.feed(speech, 1);
  expect(next.sent).toHaveLength(12);
});

test('ложный кандидат и mute возвращают хвост и новые чанки, старый onended безопасен', () => {
  for (const mute of [false, true]) {
    const m = mock();
    m.feed(speech, 12);
    m.feed(silence, 32);
    const audio = btoa('\0\0'.repeat(24000));
    m.receive({kind:'audio', audio});
    m.context.currentTime = 0.25;
    m.feed(speech, 7);
    expect(m.sources[0].stopped).toBe(true);
    m.receive({kind:'audio', audio});
    m.receive({kind:'done'});
    expect(m.sources).toHaveLength(1);
    m.context.currentTime = 0.5;
    if (mute) m.call.resetInput();
    else m.feed(silence, 3);
    expect(m.sources.slice(1).map(s => [s.at, s.offset])).toEqual([[0.5, 0.25], [1.25, 0]]);
    expect(m.sources[1].buffer).toBe(m.sources[0].buffer);
    m.sources[0].onended();
    m.sources[2].onended();
    expect(m.updates.findLast(item => 'phase' in item).phase).toBe('Озвучиваю');
    expect(m.cancelled).toEqual([]);
    m.call.stop();
    expect(m.sources[1].stopped).toBe(true);
  }
});

for (const doneFirst of [true, false]) {
  test(`подтверждение один раз после done и последнего onended, done первым: ${doneFirst}`, () => {
    const m = mock();
    m.feed(speech, 12);
    m.feed(silence, 32);
    const [turnId] = m.turns;
    expect(turnId).toBeString();
    const chunk = {kind:'audio', audio:btoa('\0\0'.repeat(2400)), turnId};
    m.receive(chunk);
    m.sources[0].onended();
    expect(m.played).toEqual([]);
    m.receive(chunk);
    m.receive({kind:'done', turnId:crypto.randomUUID()});
    const done = () => m.receive({kind:'done', turnId});
    const end = () => m.sources[1].onended();
    if (doneFirst) done(); else end();
    expect(m.played).toEqual([]);
    if (doneFirst) end(); else done();
    done();
    end();
    expect(m.played).toEqual([turnId]);
  });
}

test('остановка после done отменяет остаток без подтверждения из старого onended', () => {
  const m = mock();
  m.feed(speech, 12);
  m.feed(silence, 32);
  const [turnId] = m.turns;
  m.receive({kind:'audio', audio:btoa('\0\0'.repeat(2400)), turnId});
  m.receive({kind:'done', turnId});
  m.context.currentTime = 0.04;
  m.call.stop();
  m.sources[0].onended();
  expect(m.cancelled).toEqual([40]);
  expect(m.played).toEqual([]);
});

test('короткое «да» в тишине отправляется один раз без перебивания', () => {
  const m = mock();
  for (const gain of [0.5, 0.9, 1.4, 1.5]) m.feed(speech.map(x => x * gain), 1);
  m.feed(silence, 31);
  expect(m.commits).toBe(0);
  m.feed(silence, 40);
  expect(m.commits).toBe(1);
  expect(m.cancelled).toEqual([]);
});

test('Live передаёт непрерывный PCM, принимает ответ без commit, перебивание не отменяет задачу', () => {
  const m = mock('openai/gpt-live-1');
  m.feed(silence, 2);
  expect(m.sent.length).toBe(2);
  m.feed(speech, 1);
  m.receive({kind:'liveAudio',audio:btoa(m.sent[2])});
  expect(m.sources.length).toBe(1);
  m.feed(speech, 30);
  expect(m.sources[0].stopped).toBe(true);
  expect(m.cancelled).toEqual([]);
  expect(m.commits).toBe(0);
  m.call.resetInput();
  m.call.stop();
  m.feed(speech, 3);
  expect(m.sent).toHaveLength(33);
});

test('Live ждёт фокуса при mute с уже полученным первым пакетом liveAudio', () => {
  const m = mock('gpt-live-1');
  m.call.focus(false);
  m.receive({kind:'liveAudio', audio:btoa('\0\x10'.repeat(2400))});
  m.call.resetInput();
  expect(m.sources).toHaveLength(0);
  m.call.focus(true);
  expect(m.sources).toHaveLength(1);
  m.call.focus(false);
  expect(m.sources[0].stopped).toBe(true);
  m.call.stop();
});

test('тихий статус не создаёт источники звука и не прерывает речь, в том числе при mute',()=>{
  const m = mock('gpt-live-1');
  const status = () => m.receive({kind:'task',message:'Поручение №2 · в работе'});
  status();
  expect(m.sources).toHaveLength(0);
  m.feed(speech,1);
  m.receive({kind:'liveAudio',audio:btoa(m.sent[0])});
  status();
  m.call.resetInput();
  status();
  expect(m.sources).toHaveLength(1);
  expect(m.sources[0].stopped).not.toBe(true);
  expect(m.cancelled).toHaveLength(0);
  m.call.stop();
  const count=m.updates.length;
  status();
  expect(m.updates).toHaveLength(count);
});

test('после перебивания следующий ответ слышен и при паузе без пакетов PCM', () => {
  const m = mock('gpt-live-1');
  m.feed(speech, 1);
  const reply = () => m.receive({kind:'liveAudio',audio:btoa(m.sent[0])});
  reply();
  m.feed(speech, 30);
  expect(m.sources[0].stopped).toBe(true);
  reply();
  expect(m.sources).toHaveLength(1);
  m.context.currentTime += 1;
  reply();
  expect(m.sources).toHaveLength(2);
  m.call.stop();
});

test('запоздалый ответ подтверждения не вытесняет новую запись и её воспроизведение', () => {
  const m = mock({mode:'cascade'});
  const late = {kind:'answer',turnId:crypto.randomUUID()};
  m.feed(speech,12);
  m.receive(late);
  m.feed(silence,32);
  const [turnId] = m.turns;
  m.receive(late);
  m.receive({kind:'audio',turnId,audio:btoa('\0\0'.repeat(2400))});
  expect(m.sources).toHaveLength(1);
  m.receive({kind:'done',turnId});
  m.receive(late);
  expect(m.sources[0].stopped).not.toBe(true);
  m.sources[0].onended();
  expect(m.played).toEqual([turnId]);
});

test('Cascade отбрасывает длинную реплику целиком и слушает снова только после паузы', async () => {
  const commands = [], updates = [], errors = [];
  const active = {ready:Promise.resolve(true)};
  const api = realtimeTransport(async cmd => { commands.push(cmd); }, () => active);
  const call = realtimeCall(api, {currentTime:0}, change => updates.push(change), error => errors.push(error));
  const model = {mode:'cascade'};
  await call.start(model, 'voice');
  const feed = (samples, n) => { for (let i=0; i<n; i++) call.frame(samples); };
  feed(silence, 55);
  feed(speech, 40);
  feed(silence, 10);
  // 55 кадров с началом речи, ещё 28 кадров речи и 10 кадров паузы.
  feed(speech, 58000 / 25 - 55 - 28 - 10);
  await Promise.resolve();
  expect(commands.filter(c => c.type === 'realtimeCommit')).toHaveLength(0);
  expect(commands.filter(c => c.type === 'realtimeDiscard')).toEqual([
    expect.objectContaining({streamId:commands[0].streamId,turnId:commands[1].turnId}),
  ]);
  expect(updates.filter(u => u.task)).toEqual([{task:expect.stringMatching(/повторите короче/i)}]);
  const count = commands.length;
  feed(speech, 160);
  feed(silence, 31);
  feed(speech, 40);
  feed(silence, 32);
  expect(commands).toHaveLength(count);
  expect(call.streaming).toBe(false);
  feed(speech, 16);
  feed(silence, 32);
  expect(updates.findLast(u => 'task' in u).task).toBe('');
  const next = commands.at(-1);
  expect(next.type).toBe('realtimeCommit');
  expect(next.streamId).toBe(commands[0].streamId);
  expect(commands.slice(count).filter(c => c.type === 'realtimeAudio' && c.streamId === next.streamId)).toHaveLength(48);
  const packets = commands.filter(c=>c.type === 'realtimeAudio');
  expect(commands[1].turnId).toBeTruthy();
  expect([...new Set(packets.map(c=>c.turnId))]).toEqual([commands[1].turnId,next.turnId]);
  expect(errors).toEqual([]);
  call.stop();
});

test('Gemini Live передаёт PCM без commit и отключает звук при локальном и удалённом перебивании',()=>{
  const m=mock('google/gemini-live-1');
  m.feed(speech,1);
  const reply=()=>m.receive({kind:'liveAudio',audio:btoa(m.sent[0])});
  reply();
  m.receive({kind:'interrupted'});
  expect(m.sources[0].stopped).toBe(true);
  m.context.currentTime+=1;
  reply();
  m.feed(speech,30);
  expect(m.sources[1].stopped).toBe(true);
  expect(m.cancelled).toEqual([0]);
  expect(m.commits).toBe(0);
  m.call.stop();
});

test('Отдельные Vercel-маршруты Live продолжают передавать непрерывную речь',()=>{
  for (const id of ['voice-vercel/openai/gpt-live-1','voice-vercel/google/gemini-live-1']) {
    const m=mock(id);
    m.feed(silence,2);
    expect(m.sent.length).toBe(2);
    expect(m.commits).toBe(0);
    m.call.stop();
  }
});

test('Локальный ответ ждёт конца реплики, перебивание отсекает только его хвост',()=>{
  const m=mock();
  const audio=btoa('\0\x10'.repeat(2400));
  const packet={kind:'secretaryAudio',turnId:'one',audio};
  m.feed(speech,20);
  m.receive(packet);
  expect(m.sources.length).toBe(0);
  m.feed(silence,32);
  m.receive({kind:'done',turnId:m.turns[0]});
  expect(m.sources.length).toBe(1);
  m.feed(speech,24);
  expect(m.sources[0].stopped).toBe(true);
  m.receive(packet);
  m.feed(silence,32);
  m.receive({kind:'done',turnId:m.turns[1]});
  m.receive({...packet,turnId:'two'});
  expect(m.sources.length).toBe(2);
  m.call.stop();
});

const localChunk = (turnId, audio = btoa('\0\x10'.repeat(2400))) => ({kind:'secretaryAudio', turnId, audio});
const localEnd = turnId => ({kind:'secretaryEnd', turnId});

for (const model of ['gpt-realtime-mini', 'openai/gpt-live-1', 'google/gemini-live-1',
  {mode:'cascade', llm:'voice-pag/qwen3.8-flash'}]) {
  test(`Локальная речь: конец не обрезает PCM, поздние события не возвращают хвост, ${model.llm ?? model}`, () => {
    const m = mock(model);
    m.receive({kind:'ready', utterances:true});
    m.feed(speech,12);
    m.feed(silence,31);
    expect(m.commits).toBe(0);
    m.feed(silence,1);
    expect(m.commits).toBe(1);
    const [turnId] = m.turns;
    m.receive(localChunk('one'));
    m.receive(localChunk('one'));
    m.receive(localEnd('one'));
    expect(m.sources).toHaveLength(0);
    m.receive({kind:'done',turnId});
    m.receive(localEnd('one'));
    m.receive(localChunk('one'));
    expect(m.sources.map(s=>s.at)).toEqual([0,0.1]);
    expect(m.sources.some(s=>s.stopped)).toBe(false);
    m.feed(speech,10);
    expect(m.sources.every(s=>s.stopped)).toBe(true);
    m.receive(localChunk('one'));
    m.feed(silence,32);
    m.receive({kind:'done',turnId:m.turns[1]});
    expect(m.sources).toHaveLength(2);
    expect(m.played).toEqual([]);
    expect(m.cancelled).toEqual([]);
    m.call.stop();
  });
}

test('Отмена отбрасывает отложенные блоки и запоздалые ответы нескольких реплик', () => {
  const m = mock();
  for (const id of ['one','two']) {
    m.feed(speech,12);
    m.feed(silence,32);
    m.receive(localChunk(id));
    m.call.cancel();
  }
  m.feed(speech,12);
  m.feed(silence,32);
  m.receive({kind:'done',turnId:m.turns.at(-1)});
  for (const id of ['one','two',...m.turns.slice(0,2)]) m.receive(localChunk(id));
  expect(m.sources).toHaveLength(0);
  m.receive(localChunk('next'));
  expect(m.sources).toHaveLength(1);
  m.call.stop();
});

test('Перебивание между блоками местного синтеза и повтор answer не возобновляют ответ', () => {
  const m = mock();
  m.receive(localChunk('one'));
  m.sources[0].onended();
  m.feed(speech,16);
  m.feed(silence,32);
  m.receive({kind:'done',turnId:m.turns[0]});
  m.receive(localChunk('one'));
  expect(m.sources).toHaveLength(1);
  const event = {kind:'answer',turnId:'answer'};
  expect(m.receive(event)).toBe(true);
  m.receive({kind:'done',turnId:event.turnId});
  expect(m.receive(event)).toBe(false);
  m.call.stop();
});

test('Задержка до звука учитывает тихий блок и смещение первого сигнала внутри следующего', () => {
  const m = mock();
  m.feed(speech,12);
  m.feed(silence,32);
  const [turnId] = m.turns;
  m.receive({kind:'audio',turnId,audio:btoa('\0\0'.repeat(2400))});
  expect(m.updates.some(u=>u.latency)).toBe(false);
  m.receive({kind:'audio',turnId,audio:btoa('\0\0'.repeat(1200)+'\0\x10')});
  expect(m.updates.find(u=>u.latency).latency[1]).toBeGreaterThanOrEqual(150);
  m.call.stop();
});

test('После done новая речь блокирует запоздалый синтез для предыдущего turnId', () => {
  const m = mock();
  m.feed(speech,12);
  m.feed(silence,32);
  m.receive({kind:'done',turnId:m.turns[0]});
  m.feed(speech,12);
  m.receive(localChunk(m.turns[0]));
  m.feed(silence,32);
  m.receive({kind:'done',turnId:m.turns[1]});
  expect(m.sources).toHaveLength(0);
  m.receive(localChunk(m.turns[1]));
  expect(m.sources).toHaveLength(1);
  m.call.stop();
});

test('Локальный звук не задерживает played облачного ответа и не повторяет его квитанцию', () => {
  const m = mock();
  m.feed(speech,12);
  m.feed(silence,32);
  const [turnId] = m.turns;
  m.receive({...localChunk(turnId),kind:'audio'});
  m.receive(localChunk('local'));
  m.receive(localEnd('local'));
  m.receive({kind:'done',turnId});
  expect(m.sources).toHaveLength(1);
  m.sources[0].onended();
  expect(m.played).toEqual([turnId]);
  expect(m.sources).toHaveLength(2);
  m.sources[1].onended();
  m.receive(localChunk('local'));
  expect(m.sources).toHaveLength(2);
  expect(m.played).toEqual([turnId]);
  m.call.stop();
});

test('Локальный замер после done пропускает тихое начало и не повторяется на следующих блоках', () => {
  const m = mock('voice-vercel/openai/gpt-live-1');
  m.receive({kind:'ready',utterances:true});
  m.feed(speech,12);
  m.feed(silence,32);
  m.receive({kind:'done',turnId:m.turns[0]});
  m.receive(localChunk('local',btoa('\0\0'.repeat(2400))));
  expect(m.updates.some(u=>u.latency)).toBe(false);
  m.receive(localChunk('local'));
  m.receive(localChunk('local'));
  m.receive(localEnd('local'));
  const timings = m.updates.filter(u=>u.latency);
  expect(timings).toHaveLength(1);
  expect(timings[0].latency[1]).toBeGreaterThanOrEqual(100);
  m.call.stop();
});

for (const started of [false,true]) test('Отмена локальной озвучки по исходной реплике, звук начался ' + started,()=>{
  const m = mock();
  m.feed(speech,12);
  m.feed(silence,32);
  const [turnId] = m.turns;
  m.receive({kind:'secretaryStart',turnId});
  m.receive({kind:'done',turnId});
  if (started) m.receive(localChunk(turnId));
  m.call.cancel();
  m.receive(localChunk(turnId));
  expect(m.cancelled).toHaveLength(1);
  expect(m.sources).toHaveLength(Number(started));
  expect(m.sources.every(s=>s.stopped)).toBe(true);
  m.call.stop();
});

test('При потере фокуса задержка измеряется один раз после фактического запуска PCM',()=>{
  const m = mock();
  m.feed(speech,12);
  m.feed(silence,32);
  const [turnId] = m.turns;
  m.call.focus(false);
  m.receive({kind:'done',turnId});
  m.receive(localChunk(turnId));
  m.receive(localChunk(turnId));
  expect(m.updates.filter(u=>u.latency)).toHaveLength(0);
  m.call.focus(true);
  expect(m.updates.filter(u=>u.latency)).toHaveLength(1);
  m.call.stop();
});

test('Первый поздний пакет прошлого поручения не попадает в очередь и замер нового ответа',()=>{
  const m = mock();
  m.feed(speech,12);
  m.feed(silence,32);
  const old = m.turns[0];
  m.receive({kind:'done',turnId:old});
  m.feed(speech,12);
  m.receive({...localChunk('late'),parentTurnId:old});
  m.feed(silence,32);
  const turnId = m.turns[1];
  m.receive({kind:'secretaryStart',turnId});
  m.receive({kind:'done',turnId});
  m.receive(localChunk('foreign'));
  expect(m.sources).toHaveLength(0);
  expect(m.updates.filter(u=>u.latency)).toHaveLength(0);
  m.receive(localChunk(turnId));
  expect(m.updates.filter(u=>u.latency)).toHaveLength(1);
  m.call.stop();
});

test('Возврат фокуса до слышимого окна уточняет оценку начала звука',()=>{
  const m = mock();
  m.feed(speech,12);
  m.feed(silence,32);
  const [turnId] = m.turns;
  m.receive({kind:'done',turnId});
  m.receive(localChunk(turnId,btoa('\0\0'.repeat(2400)+'\0\x10'.repeat(2400))));
  m.context.currentTime = 0.05;
  m.call.focus(false);
  m.call.focus(true);
  expect(m.updates.filter(u=>u.latency)).toHaveLength(2);
  m.context.currentTime = 0.16;
  m.call.focus(false);
  m.call.focus(true);
  expect(m.updates.filter(u=>u.latency)).toHaveLength(2);
  m.call.stop();
});

test('одиночный слабый тон в паузе не отодвигает конец речи и не склеивает соседние реплики', () => {
  const m = mock({mode:'cascade'});
  m.feed(speech, 18);
  m.feed(silence, 20);
  m.feed(speech.map(x => x / 12), 1);
  m.feed(silence, 11);
  expect(m.commits).toBe(1);
  m.feed(speech, 16);
  m.feed(silence, 32);
  expect(m.commits).toBe(2);
  expect(new Set(m.turns).size).toBe(2);
  m.call.stop();
});

test('продолжение после пауз 500 и 775 мс остаётся в одной реплике даже с тихим началом', () => {
  const m = mock({mode:'cascade'});
  m.feed(speech, 24);
  for (const gap of [20,31]) {
    m.feed(silence, gap);
    m.feed(speech.map(x => x / 12), 3);
    m.feed(speech, 12);
    expect(m.commits).toBe(0);
  }
  m.feed(silence, 32);
  expect(m.commits).toBe(1);
  expect(new Set(m.packetIds).size).toBe(1);
  m.call.stop();
});

test('тишина внутри последнего окна учитывается только при отсутствии продолжения через 775 мс', () => {
  const partial = speech.slice();
  partial.fill(0, 360);
  for (const resume of [false, true]) {
    const m = mock({mode:'cascade'});
    m.feed(speech, 20);
    m.feed(partial, 1);
    m.feed(silence, 30);
    expect(m.commits).toBe(0);
    const boundary = silence.slice();
    if (resume) boundary.set(speech.subarray(0,240), 360);
    m.feed(boundary, 1);
    expect(m.commits).toBe(resume ? 0 : 1);
    if (resume) {
      m.feed(speech, 15);
      m.feed(silence, 32);
      expect(m.commits).toBe(1);
    }
    m.call.stop();
  }
});

for(const fast of [true,false]) test('Начало речи в паузе между пакетами Piper сохраняет перебивание, Fast '+fast,()=>{
  const m=mock({mode:'cascade'});
  m.feed(speech,16);
  m.feed(silence,32);
  const [turnId]=m.turns;
  const packet=fast ? localChunk(turnId) : {...localChunk('report'),parentTurnId:turnId};
  if(fast) m.receive({kind:'secretaryStart',turnId});
  m.receive({kind:'done',turnId});
  m.receive(packet);
  m.context.currentTime=0.1;
  m.sources[0].onended();
  m.feed(silence,23);
  m.context.currentTime+=0.575;
  m.feed(speech,8);
  m.receive(packet);
  m.feed(speech,8);
  m.feed(silence,32);
  expect(m.commits).toBe(2);
  expect(m.cancelled).toHaveLength(1);
  expect(m.sources[1].stopped).toBe(true);
  m.receive(packet);
  expect(m.sources).toHaveLength(2);
  m.call.stop();
});

test('Отброшенное отражение не смещает время последнего голоса',()=>{
  let end;
  const input=voiceInput({audio(){}},{begin:()=>'turn',speaking:()=>false,onLevel(){},commit:t=>end=t});
  for(let i=0;i<20;i++) input.frame(speech);
  const beforeGap=performance.now();
  for(let i=0;i<20;i++) input.frame(silence);
  input.frame(speech.map(x=>x/12));
  for(let i=0;i<11;i++) input.frame(silence);
  expect(end).toBeLessThanOrEqual(beforeGap);
});

test('Два готовых отчёта одного поручения сохраняют порядок до окончания первого звука',()=>{
  const m=mock({mode:'cascade'});
  m.feed(speech,16);
  m.feed(silence,32);
  const [parentTurnId]=m.turns;
  m.receive({kind:'done',turnId:parentTurnId});
  for(const id of ['one','two']){
    m.receive({...localChunk(id),parentTurnId});
    m.receive({...localEnd(id),parentTurnId});
  }
  expect(m.sources.map(s=>s.at)).toEqual([0,0.1]);
  m.call.stop();
});

test('Отмена отложенного действия после done до первого PCM сохраняет адрес реплики',()=>{
  const m=mock({mode:'cascade'});
  m.feed(speech,16);
  m.feed(silence,32);
  const [turnId]=m.turns;
  m.receive({kind:'devicePending',turnId});
  m.receive({kind:'done',turnId});
  m.call.cancel();
  expect(m.cancelled).toHaveLength(1);
  m.receive({kind:'secretaryStart',turnId});
  m.receive(localChunk(turnId));
  expect(m.sources).toHaveLength(0);
  m.call.stop();
});

test('Отзыв права удаляет уже запланированный PCM своей команды и отсекает поздний звук',()=>{
  const m=mock({mode:'cascade'});
  m.feed(speech,16);
  m.feed(silence,32);
  const [turnId]=m.turns;
  m.receive({kind:'devicePending',turnId});
  m.receive({kind:'done',turnId});
  m.receive({kind:'secretaryStart',turnId});
  m.receive(localChunk(turnId));
  m.receive({kind:'deviceAborted',turnId:'other'});
  expect(m.sources[0].stopped).toBeFalsy();
  m.receive({kind:'deviceAborted',turnId});
  expect(m.sources[0].stopped).toBeTrue();
  m.receive(localChunk(turnId));
  expect(m.sources).toHaveLength(1);
  m.call.stop();
});
