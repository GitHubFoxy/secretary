// В изолированном audiobox: bun scripts/bench-voice-ws.ts [N=3 | --smoke]
// --paired /baseline /run/new-dir [30] — три варианта Cascade на одной записи.
// --smoke проверяет только обычный маршрут, по одному звонку на канал.
// total в мс от конца речи до первого слышимого окна с учётом тишины в очереди.
// packet — до получения пакета с этим окном. Воспроизведение моделируется на частоте PCM. Нет микрофона, динамика,
// внешней сети, времени реальной модели или HTTP MCP. Live передаёт поток во время записи.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { VoiceCalls } from '../server/calls';
import { localInput } from '../server/call-conversation';
import type { Providers } from '../server/cascade';
import { openDatabase } from '../server/database';
import type { Turn } from '../server/harness';
import { grantDataset, publishKnowledge } from '../server/knowledge';
import { LiveChat } from '../server/live-chat';
import { LiveTasks } from '../server/live-tasks';
import { dispatcherFor } from '../server/mcp-dispatcher';
import { TRANSCRIPTION_PROMPT } from '../server/persona';
import { Realtime } from '../server/realtime';
import { Sessions } from '../server/sessions';
import { piperReport } from '../server/speech';
import { voiceModel } from '../server/voice';
import { voiceInput, rate } from '../web/src/realtime-call.js';
import { VAD } from '../web/src/voice-vad.js';

const routes = ['Cascade', 'PAG', 'Native', 'Native Live'] as const;
type Route = typeof routes[number];
const devices = Bun.argv[2]==='--devices';
const phrase = devices ? 'Включи вот это видео с мака на телевизоре и кондиционер а то жарко.' : 'Какая у меня завтра тренировка?';
const opening = 'Лёгкая разминка пять минут.';
const answer = opening+' Затем три подхода по десять приседаний с минутой отдыха. В конце пять минут растяжки.';
const source = 'Тестовый журнал Сапфир';
const now = () => performance.now();
const frameSamples = rate * VAD.window / 1000;
const block = rate * 5 / 1000;
const rmsFloor = 0.004;

function inputPcm() {
  const tts = process.env.HOME + '/.secretary/tts';
  const wav = Bun.spawnSync([tts + '/piper/piper', '-m', tts + '/ru_RU-dmitri-medium.onnx',
    '--noise_scale', '0', '--noise_w', '0', '-f', '-'], {stdin: Buffer.from(phrase + '\n')});
  assert.equal(wav.exitCode, 0);
  const raw = Bun.spawnSync(['ffmpeg', '-v', 'error', '-i', 'pipe:0', '-ac', '1',
    '-ar', String(rate), '-f', 's16le', 'pipe:1'], {stdin: wav.stdout});
  assert.equal(raw.exitCode, 0);
  return raw.stdout;
}

// Одинаковые независимые от решения VAD окна RMS по 5 мс на входе и выходе.
function audible(pcm: Buffer, last = false) {
  let index = -1;
  for (let i = 0; i < pcm.length / 2; i += block) {
    const end = Math.min(i + block, pcm.length / 2);
    let sum = 0;
    for (let j = i; j < end; j++) sum += (pcm.readInt16LE(2*j) / 32768) ** 2;
    if (sum > rmsFloor ** 2 * (end - i)) {
      if (!last) return i;
      index = end;
    }
  }
  return index;
}

// Preserve actual WS output, including any leading silence. Never synthesize a replacement.
function saveRecording(path:string,pcm:Buffer) {
  const result=Bun.spawnSync(['ffmpeg','-v','error','-n','-f','s16le','-ar',String(rate),'-ac','1',
    '-i','pipe:0','-bitexact',path],{stdin:pcm});
  assert.equal(result.exitCode,0);
}

async function trial(route: Route, fast: boolean, pcm: Buffer, recording?:string) {
  const playback:Buffer[]=[], rendered:Buffer[]=[];
  let usefulRender = 0, renderMs = 0;
  const root = mkdtempSync('/tmp/ws-call-');
  const db = openDatabase(':memory:');
  const live = route === 'Native Live';
  const cascade = route === 'Cascade' || route === 'PAG';
  const llm = route === 'PAG' ? 'voice-pag/sample' : 'sample';
  const model = live ? 'openai/gpt-live-1' : 'gpt-realtime';
  const cmd = {id: 1, callId: crypto.randomUUID(), streamId: crypto.randomUUID(),
    model: cascade ? {mode:'cascade', asr:'mic', llm, tts:'out'} : model, voice: live ? 'default' : 'marin'};
  const ready = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  const failure = Promise.withResolvers<never>();
  const fail = (error: unknown) => failure.reject(error);
  const sent: Buffer[] = [], received: Buffer[] = [];
  const spoken: string[] = [];
  let transcript = '', asrStart = 0, asrEnd = 0, readerStart = 0;
  let secretary = 0, mentor = 0, cloud = 0, recognitions = 0, connections = 0;
  let inputBytes = 0, receivedBytes = 0, committed = false;
  const turn: Turn = async (options, text) => {
    try {
      options.onSessionId(options.resumeId ?? crypto.randomUUID());
      options.onDispatching();
      options.onAccepted();
      let result = full;
      if (options.mcpRole === 'specialist') {
        mentor++;
        assert.equal(text, transcript);
      } else if (++secretary === 1) {
        assert(text.includes(transcript));
        const reauthorize = () => assert(sessions.authorizeMcp(1, 'Bearer ' + options.mcpToken));
        reauthorize();
        await dispatcherFor(sessions, 1, {}, {reauthorize}).execute('send', {
          id: specialist.id, mode: 'follow_up', clientMessageId: crypto.randomUUID(), message: transcript,
        });
        result = 'NO_REPLY';
      } else {
        assert(text.includes('[report #' + specialist.id + ' ') && text.includes(answer));
      }
      options.onEvent({type:'result', result});
      return true;
    } catch (e) { fail(e); return false; }
  };
  const sessions = new Sessions(db, {
    turns: {claude: turn}, checkModel: async () => {}, onChange() {},
    onEvent(session, event) { if (event.type === 'status') rt.progress(session.id, event.status); },
  });
  sessions.load(root);
  const specialist = await sessions.create({folder: root + '/mentor', name: 'Mentor', harness:'claude', model:'opus', reasoning:null});
  const day = new Date(Date.now() + 86400000).toISOString().slice(0,10);
  const key = 'plan';
  const expected = grantDataset(db, specialist.id, key, 'UTC', ['тренировка']);
  const {revision} = publishKnowledge(db, specialist.id, {key, expected, entries:[{day, answer, source}],
    validUntil:new Date(Date.now()+3600000).toISOString()});
  const full = devices ? 'Имитация. LG — воспроизведение с позиции Helium подтверждено. Кондиционер — охлаждение подтверждено.' : day+'\n\n'+answer+'\n\nИсточник — Mentor · '+source+' · версия '+revision;
  sessions.setFastMode(fast);

  function asr() {
    const local = localInput.openAsr('secretary-local');
    return {
      ...local,
      audio(data: string) {
        const bytes = Buffer.from(data, 'base64');
        received.push(bytes);
        receivedBytes += bytes.length;
        local.audio(data);
      },
      async finish() {
        assert(committed, 'ASR до commit');
        assert.equal(++recognitions, 1);
        asrStart = now();
        transcript = await local.finish();
        asrEnd = now();
        if(!devices) assert.equal(transcript.toLowerCase().replace(/[.?!]/g, ''), phrase.toLowerCase().slice(0,-1));
        return transcript;
      },
    };
  }
  function forbidden(): never {
    cloud++;
    const error = Error('Лишний вызов облачного ответа');
    fail(error);
    throw error;
  }
  const providers: Providers = {
    catalog: () => ({asr:[{id:'mic', name:'GigaAM'}], llm:[{id:llm, name:llm}],
      tts:[{id:'out', name:'stub', voices:['marin']}]}),
    openAsr: asr, generateCloud: forbidden, speakCloud: forbidden,
  };

  // Вместо сетевого ASR принимаем только служебные кадры и микрофонный PCM.
  function connect() {
    assert(!cascade && ++connections === 1);
    const input = asr();
    const receive = (type:string, fields = {}) =>
      socket.onmessage!(new MessageEvent('message', {data: JSON.stringify({type, ...fields})}));
    const socket = {
      readyState: 1, bufferedAmount: 0, close() {},
      send(raw:string) {
        const event = JSON.parse(raw);
        if ([answer, source, 'Mentor'].some(value => raw.includes(value))) forbidden();
        if (event.type === (live ? 'session.start' : 'session.update')) {
          if (event.session?.instructions !== TRANSCRIPTION_PROMPT || event.session.tools) forbidden();
          queueMicrotask(() => receive(live ? 'session.started' : 'session.updated'));
          return;
        }
        if (event.type === (live ? 'session.input_audio.append' : 'input_audio_buffer.append')) {
          input.audio(event.audio);
          // Live дополняет последний блок нулями и затем отправляет тишину.
          if (!live || !committed || receivedBytes < inputBytes || recognitions) return;
        } else if (live || event.type !== 'input_audio_buffer.commit') forbidden();
        const item_id = crypto.randomUUID();
        if (!live) receive('input_audio_buffer.committed', {item_id});
        input.finish().then(text => {
          if (live) receive('session.input_transcript.delta', {delta:text});
          else receive('conversation.item.input_audio_transcription.completed', {item_id, transcript:text});
        }).catch(fail);
      },
    } as unknown as WebSocket;
    queueMicrotask(() => socket.onopen!(new Event('open')));
    return socket;
  }
  const calls = new VoiceCalls(db, () => {});
  const rt = new Realtime(calls, event => sessions.get(1).emit(event), {
    SECRETARY_REALTIME_MODEL:model, SECRETARY_REALTIME_KEY:'synthetic',
    SECRETARY_REALTIME_ENDPOINT:'wss://mock.invalid/realtime',
  }, connect, new LiveTasks(sessions, db), new LiveChat(sessions, db), providers, undefined, undefined,
  (text, signal) => {
    const start = now();
    readerStart ||= start;
    spoken.push(text);
    const reading = piperReport(text,signal);
    function renderedBlock(bytes:Buffer) {
      if (!usefulRender && audible(bytes)>=0) usefulRender=now();
      rendered.push(bytes);
    }
    const result = reading.then(bytes=>{
      renderMs += now()-start;
      if (!reading.onPcm) renderedBlock(bytes);
      return bytes;
    });
    // Preserve the production streaming contract. An async wrapper would
    // silently discard the onPcm hook and benchmark whole-buffer delivery.
    if (!reading.onPcm) return result;
    return Object.assign(result,{onPcm(emit:(bytes:Buffer)=>void){
      reading.onPcm!(bytes=>{renderedBlock(bytes);emit(bytes);});
    }});
  }, sessions);

  let owner: (event:object) => void;
  const server = Bun.serve({
    hostname:'127.0.0.1', port:0,
    fetch(req, server) { if (!server.upgrade(req)) return new Response(null, {status:400}); },
    websocket: {
      open(ws) { owner = event => { ws.send(JSON.stringify(event)); }; },
      async message(_, raw) {
        try {
          const m = JSON.parse(String(raw));
          switch (m.type) {
            case 'callStart': calls.start(m, owner); break;
            case 'realtimeStart': await rt.start(m, owner); break;
            case 'realtimeAudio': rt.stream(m, owner).audio(m.audio, m.turnId); break;
            case 'realtimeCommit':
              committed = true;
              rt.stream(m, owner).commit(m.turnId);
              break;
            case 'callEnd':
              calls.end(m, owner);
              rt.close(owner);
              owner({type:'ended'});
              break;
            default: throw Error('Неизвестный кадр');
          }
        } catch (e) { fail(e); }
      },
    },
  });
  const ws = new WebSocket('ws://127.0.0.1:' + server.port);
  const {id, callId, streamId} = cmd;
  const send = (type:string, data = {}) => ws.send(JSON.stringify({type, id, callId, streamId, ...data}));
  const output = new Set<string>();
  let first = 0, leading = 0, ends = 0, done = 0, commit = 0, speechEnd = 0;
  let starts = 0, audibleAt = 0, queuedUntil = 0;
  const inputId = crypto.randomUUID();
  const started = now();
  const timer = setTimeout(() => fail(Error('Таймаут звонка')), 90000);
  ws.onerror = () => fail(Error('Ошибка loopback'));
  ws.onopen = () => { send('callStart'); send('realtimeStart', cmd); };
  ws.onmessage = ({data}) => {
    const at = now();
    try {
      const e = JSON.parse(data);
      if (e.type === 'ended') return ended.resolve();
      assert.equal(e.callId, cmd.callId);
      assert.equal(e.streamId, cmd.streamId);
      switch (e.kind) {
        case 'ready':
          if (live) assert(e.utterances);
          ready.resolve();
          break;
        case 'devicePending':
          assert(devices && fast && !done && e.turnId===inputId);
          break;
        case 'secretaryStart':
          assert(fast && (devices || !done) && e.turnId === inputId);
          starts++;
          break;
        case 'thinking': break;
        case 'done': done++; break;
        case 'secretaryAudio': {
          if (fast) assert(starts === 1 && e.turnId === inputId);
          output.add(e.turnId);
          const bytes = Buffer.from(e.audio, 'base64');
          playback.push(bytes);
          if (!first) {
            const offset = audible(bytes);
            const play = Math.max(at, queuedUntil);
            if (offset >= 0) {
              first = at;
              audibleAt = play + offset * 1000 / rate;
            }
            queuedUntil = play + bytes.length * 500 / rate;
            leading += (offset < 0 ? bytes.length / 2 : offset) * 1000 / rate;
          }
          break;
        }
        case 'secretaryEnd':
          assert(output.has(e.turnId));
          ends++;
          send('callEnd', {durationMs:Math.round(now() - started)});
          break;
        default: throw Error('Неожиданный ответ ' + e.kind + ' ' + (e.message ?? ''));
      }
    } catch (e) { fail(e); }
  };
  try {
    await Promise.race([ready.promise, failure.promise]);
    const input = voiceInput({
      audio(audio:string, turnId:string) {
        const bytes = Buffer.from(audio,'base64');
        sent.push(bytes);
        inputBytes += bytes.length;
        send('realtimeAudio', {audio, turnId});
      },
    }, {
      cascade: () => cascade, speaking: () => false, onLevel() {}, pause() {},
      overflow() { throw Error('Переполнение VAD'); }, begin: () => inputId,
      commit(_:number, turnId:string) {
        commit = now();
        send('realtimeCommit', {turnId});
      },
    });
    const last = audible(pcm, true);
    assert(last > 0);
    const start = now();
    for (let pos = 0; !commit; pos += frameSamples) {
      assert(pos < pcm.length / 2 + 2 * rate, 'VAD не завершил реплику');
      const frame = new Float32Array(frameSamples);
      for (let j=0; j<frame.length && (pos+j)*2<pcm.length; j++)
        frame[j] = pcm.readInt16LE(2*(pos+j)) / 32768;
      const end = pos + frame.length;
      const wait = start + end * 1000 / rate - now();
      if (wait > 0) await Bun.sleep(wait);
      if (pos < last && last <= end) speechEnd = now() - (end-last)*1000/rate;
      input.frame(frame);
    }
    assert(speechEnd > 0, 'VAD обрезал речь');
    await Promise.race([ended.promise, failure.promise]);
    assert.deepEqual([recognitions, connections, cloud, done, output.size, ends], [1, cascade ? 0 : 1, 0, 1, 1, 1]);
    const wire = Buffer.concat(received);
    assert(wire.subarray(0,inputBytes).equals(Buffer.concat(sent)) && wire.subarray(inputBytes).every(x=>x===0));
    assert.deepEqual([secretary, mentor], fast ? [0,0] : [2,1]);
    assert.equal(starts, Number(fast));
    assert.equal(spoken.join(' '), full.replace(/\s+/g,' '));
    assert(spoken[0].includes(devices ? 'Имитация.' : opening), 'Первая порция не содержит полного предложения');
    assert(first >= usefulRender && usefulRender >= readerStart && readerStart >= asrEnd);
    const audio = Buffer.concat(playback);
    assert(audio.equals(Buffer.concat(rendered)), 'PCM с WS отличается от полного результата Piper');
    assert(!sessions.get(1).busy && !specialist.busy);
    assert.equal(sessions.get(1).queue.length + specialist.queue.length, 0);
    if (recording) saveRecording(recording,audio);
    return {route, fast, transcript, full, spoken, samples:audio.length/2,
      tts:usefulRender-readerStart, renderMs, ws:first-usefulRender, playback:audibleAt-first,
      vad:commit-speechEnd, asr:asrEnd-asrStart,
      beforeAsr:asrStart-commit, dispatch:readerStart-asrEnd, ttsWs:first-readerStart,
      leading, packet:first-speechEnd, total:audibleAt-speechEnd, secretary, mentor, cloud, responses:ends};
  } finally {
    clearTimeout(timer);
    ws.close();
    rt.close(owner!);
    calls.close(owner!);
    server.stop(true);
    db.close();
    rmSync(root, {recursive:true, force:true});
  }
}

assert.equal(process.env.SECRETARY_TEST_LOCAL_AUDIO, '1', 'Запустите внутри audiobox');
assert.equal(await voiceModel(), 'gigaam');
// --paired /baseline /run/new-dir [30]. В обеих изолированных копиях нужен
// этот же скрипт. В /baseline лежат server и web/src из архива 839f3c29.
// Один вход, отдельный процесс на звонок. Порядок сбалансирован по позициям.
async function paired() {
  const baseline = resolve(Bun.argv[3],'scripts/bench-voice-ws.ts');
  assert.notEqual(baseline,import.meta.path);
  assert(readFileSync(baseline).equals(readFileSync(import.meta.path)));
  const folder = resolve(Bun.argv[4]);
  const count = Number(Bun.argv[5] ?? 30);
  assert(Number.isSafeInteger(count) && count >= 3);
  mkdirSync(folder,{mode:0o700});
  const pcm = inputPcm();
  saveRecording(folder+'/input.wav',pcm);
  const variants = ['839f3c29-fast','fast','ordinary'];
  let reference:string|undefined;
  for (let i=0;i<count;i++) {
    for (let j=0;j<variants.length;j++) {
      const mode = variants[(i+j)%variants.length];
      const script = mode===variants[0] ? baseline : import.meta.path;
      const recording = (i+1)+'-'+mode+'.wav';
      const child = Bun.spawnSync([process.execPath,script,'--sample',mode,folder+'/'+recording],
        {stdin:pcm,stderr:'inherit'});
      assert.equal(child.exitCode,0,recording);
      const row = JSON.parse(child.stdout.toString());
      reference ??= row.full;
      assert.equal(row.full,reference,'Текст ответа изменился между звонками');
      const line = JSON.stringify({round:i+1,mode,recording,...row});
      appendFileSync(folder+'/results.jsonl',line+'\n');
      console.log(line);
    }
  }
}

if (devices) {
  process.env.SECRETARY_FAST_VIRTUAL='1';
  process.env.SECRETARY_FAST_ALLOW='video,cool';
  const folder=resolve(Bun.argv[3]);
  mkdirSync(folder,{mode:0o700});
  const pcm=inputPcm();
  saveRecording(folder+'/input.wav',pcm);
  for(const route of routes) {
    const row=await trial(route,true,pcm,folder+'/'+route.replace(' ','-')+'.wav');
    appendFileSync(folder+'/results.jsonl',JSON.stringify(row)+'\n');
    console.log(JSON.stringify(row));
  }
} else if (Bun.argv[2]==='--paired') {
  await paired();
} else if (Bun.argv[2]==='--sample') {
  const pcm = readFileSync(0);
  const row = await trial('Cascade',Bun.argv[3]!=='ordinary',pcm,Bun.argv[4]);
  console.log(JSON.stringify(row));
} else {
  const smoke = Bun.argv[2] === '--smoke';
  const n = smoke ? 1 : Number(Bun.argv[2] ?? 3);
  assert(Number.isSafeInteger(n) && (smoke || n >= 3));
  const pcm = inputPcm();
  const results = [];
  const folder = Bun.argv[3];
  if (folder) saveRecording(folder+'/input.wav',pcm);
  for (let i=0; i<n; i++) {
    for (const route of routes) {
      for (const fast of smoke ? [false] : i%2 ? [true,false] : [false,true]) {
        const file = folder && i===0 ? folder+'/'+route.replace(' ','-')+(fast?'-fast':'-ordinary')+'.wav' : undefined;
        const row = await trial(route, fast, pcm,file);
        results.push(row);
        console.log(JSON.stringify(row));
      }
    }
  }
  for (const route of routes) {
    for (const fast of smoke ? [false] : [false,true]) {
      const ms = results.filter(r => r.route===route && r.fast===fast).map(r=>r.total).sort((a,b)=>a-b);
      console.log(JSON.stringify({route,fast,n:ms.length,p50_ms:ms[Math.ceil(n*.5)-1],p95_ms:ms[Math.ceil(n*.95)-1]}));
    }
  }
}
