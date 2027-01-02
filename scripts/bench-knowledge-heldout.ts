// После заморозки: bun scripts/bench-knowledge-heldout.ts tests/knowledge-heldout.json
// Выводим только агрегаты. Эталон используется для оценки, но не передаётся маршрутизатору.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Turn } from '../server/harness';

const labels = {
  plan: ['тренировка','занятие','тренировочный план'],
  menu: ['меню','питание','рацион'],
  agenda: ['встреча','календарь','расписание встреч'],
};
type Query = {text:string; key:keyof typeof labels|null; offset:number|null; source?:boolean};
const zone = 'Europe/Paris';
const now = Date.parse('2027-03-10T12:00:00+01:00');
const ordinary = 'Ответ синтетического Secretary.';
const marker = 'KBench';

function entry(key:string, offset:number) {
  const day = new Date(now + offset * 86400000).toISOString().slice(0,10);
  // Дату проверяем независимо от маркеров ответа и источника.
  const id = key + String(offset + 7).padStart(2,'0');
  return {day, answer:marker+'Answer'+id, source:marker+'Source'+id};
}

function valid(q:Query) {
  return q && typeof q.text === 'string' && q.text.trim() &&
    (q.source === undefined || typeof q.source === 'boolean') &&
    (q.key === null ? q.offset === null : Object.hasOwn(labels,q.key) &&
      q.offset !== null && Number.isInteger(q.offset) && q.offset >= -7 && q.offset <= 14);
}

function stats(enabled:boolean) {
  return {enabled, total:0, eligible:0, fast:0, agent:0, routed:0, correct:0, covered:0, fastCorrect:0,
    falsePositives:0, correctDate:0, correctContent:0, sourceQueries:0, correctSource:0,
    answers:0, calls:0, asrLoss:0, missing:0, duplicates:0, leaks:0, wrongMarkers:0, failures:0, fastMs:[] as number[], agentMs:[] as number[]};
}
type Stats = ReturnType<typeof stats>;

function latency(ms:number[]) {
  ms.sort((a,b)=>a-b);
  const percentile = (p:number) => ms.length ? +ms[Math.ceil(ms.length*p)-1].toFixed(3) : null;
  return {n:ms.length,p50_ms:percentile(.5),p95_ms:percentile(.95)};
}

function report(s:Stats) {
  const ratio = (count:number,total=s.total) => ({count,total,rate:total ? count/total : null});
  return {
    enabled:s.enabled, queries:s.total, answers:s.answers, harnessCalls:s.calls,
    routeAccuracy:ratio(s.routed), exactAccuracy:ratio(s.correct),
    fastShare:ratio(s.fast), agentShare:ratio(s.agent), coverage:ratio(s.covered,s.eligible),
    fastPrecision:ratio(s.fastCorrect,s.fast), falsePositiveRate:ratio(s.falsePositives,s.total-s.eligible),
    dateAccuracy:ratio(s.correctDate,s.eligible), contentAccuracy:ratio(s.correctContent,s.eligible),
    sourceFollowUpAccuracy:ratio(s.correctSource,s.sourceQueries),
    asrLoss:s.asrLoss, missing:s.missing, duplicates:s.duplicates, leaks:s.leaks, wrongMarkers:s.wrongMarkers, failures:s.failures,
    fast:latency(s.fastMs), ordinary:latency(s.agentMs),
  };
}

async function bench(home:string, dialogues:Query[][], channel='text') {
  const outcomes:{fast:boolean;ok:boolean}[]=[];
  const {openDatabase} = await import('../server/database');
  const {Sessions} = await import('../server/sessions');
  const {VoiceCalls} = await import('../server/calls');
  const {voiceKnowledge} = await import('../server/voice-knowledge');
  const {chatMessage,chatTranscript} = await import('../server/chat');
  const {grantDataset,publishKnowledge} = await import('../server/knowledge');

  async function run(dialogue:Query[], s:Stats) {
    const db = openDatabase(':memory:');
    try {
      const peer = () => {};
      let calls = 0, inputs = 0, leaked = false;
      const replies:{text:string; fast:boolean; at:number}[] = [];
      const turn:Turn = async (options,text) => {
        calls++;
        if (!options.secretary || text.includes(marker) || options.systemPrompt?.includes(marker)) leaked = true;
        options.onSessionId(options.resumeId ?? crypto.randomUUID());
        options.onDispatching();
        options.onAccepted();
        options.onEvent({type:'result',result:ordinary});
        return true;
      };
      const sessions = new Sessions(db,{
        turns:{claude:turn}, checkModel:async()=>{}, onChange(){},
        onEvent(session,event,cursor) {
          if (session.id!==1 || !cursor) return;
          const message = chatMessage(event,'',1,db);
          if (message?.kind==='user') inputs++;
          if (message?.kind==='agent')
            replies.push({text:message.text,fast:!!event.knowledge,at:performance.now()});
        },
      });
      sessions.load(home);
      for (const [key,names] of Object.entries(labels)) {
        const specialist = await sessions.create({folder:join(home,key),name:key,harness:'claude',model:'opus',reasoning:null});
        grantDataset(db,specialist.id,key,zone,names);
        publishKnowledge(db,specialist.id,{key,expected:0,
          entries:Array.from({length:22},(_,i)=>entry(key,i-7)),
          validUntil:new Date(now+3600000).toISOString()});
      }
      sessions.setFastMode(s.enabled);
      const main = sessions.get(1);
      const cmd = {id:1,callId:crypto.randomUUID(),streamId:crypto.randomUUID()};
      const voice = channel==='call-final' ? new VoiceCalls(db,()=>{}) : undefined;
      voice?.start(cmd,peer);
      const callRoute = voice && voiceKnowledge(voice,sessions,cmd,peer);
      const speech = voice && Object.assign(voice.target(cmd,peer),{localReply(){}});
      for (const q of dialogue) {
        if (!q.text.trim()) {
          s.asrLoss++;
          s.failures++;
          s.total++;
          if (s.enabled && q.key!==null) {
            s.eligible++;
            if (q.source) s.sourceQueries++;
          }
          if (s.enabled) outcomes.push({fast:false,ok:false});
          continue;
        }
        calls = inputs = 0;
        replies.length = 0;
        leaked = false;
        const id = crypto.randomUUID();
        const send = () => {
          if (!callRoute) return main.send(q.text, [], { inputFiles: [], clientMessageId: id, ownerInput: {peer} });
          voice!.requireActive(cmd,peer).turnIds.add(id);
          if (callRoute(q.text,id)===null) main.send(q.text, [], { voice: true, speechTarget: speech, inputFiles: [], clientMessageId: id, callId: cmd.callId, ownerInput: {peer} });
        };
        const start = performance.now();
        send();
        await new Promise<void>(resolve=>setImmediate(resolve));
        const missing = !inputs || !replies.length;
        // Повтор доставки с тем же UUID не должен создать новый ход или ответ.
        send();
        await new Promise<void>(resolve=>setImmediate(resolve));
        const first = replies[0];
        const fast = replies.some(r=>r.fast);
        const expected = s.enabled && q.key!==null;
        const route = expected ? fast && !calls : !fast && calls===1;
        const duplicate = inputs>1 || replies.length>1 || calls>1 || (fast && calls>0);
        const text = first?.text ?? '';
        const wanted = expected ? entry(q.key!,q.offset!) : undefined;
        const dates = text.match(/\d{4}-\d{2}-\d{2}/g) ?? [];
        const dateOK = !!wanted && dates.includes(wanted.day) && dates.every(day=>day===wanted.day);
        const contentOK = wanted ? text.includes(wanted.source) && (q.source || text.includes(wanted.answer)) : text===ordinary;
        let wrongMarker = false;
        for (const reply of replies) {
          const markers = reply.text.match(/KBench\w+/g) ?? [];
          if (markers.some(value=>value!==wanted?.source && value!==wanted?.answer)) wrongMarker = true;
        }
        const ok = route && !missing && !duplicate && !leaked && !wrongMarker && contentOK && (!expected || dateOK);
        if (s.enabled && modes.includes(s)) outcomes.push({fast,ok});
        s.total++;
        s.answers += replies.length;
        s.calls += calls;
        if (expected) {
          s.eligible++;
          if (fast) s.covered++;
          if (dateOK) s.correctDate++;
          if (contentOK) s.correctContent++;
          if (q.source) {
            s.sourceQueries++;
            if (ok) s.correctSource++;
          }
        } else if (fast) s.falsePositives++;
        if (fast) s.fast++;
        if (calls) s.agent++;
        if (route) s.routed++;
        if (missing) s.missing++;
        if (duplicate) s.duplicates++;
        if (leaked) s.leaks++;
        if (wrongMarker) s.wrongMarkers++;
        if (ok) {
          s.correct++;
          if (fast) s.fastCorrect++;
          (fast ? s.fastMs : s.agentMs).push(first.at-start);
        } else s.failures++;
      }
      voice?.close(peer);
      if (main.queue.length || main.busy || chatTranscript(db,1).includes(marker) ||
          JSON.stringify(main.eventsForMcp(Number.MAX_SAFE_INTEGER,0)).includes(marker) ||
          db.query("SELECT 1 FROM message_search WHERE text LIKE '%KBench%' LIMIT 1").get())
        throw Error('После диалога осталась работа или данные публикаций доступны агенту');
    } finally { db.close(); }
  }

  const modes = [stats(false),stats(true)];
  for (const s of modes) await run([{text:'Завтра тренировка?',key:'plan',offset:1}],stats(s.enabled));
  for (const [i,dialogue] of dialogues.entries()) {
    await run(dialogue,modes[i%2]);
    await run(dialogue,modes[1-i%2]);
  }
  console.log(JSON.stringify({channel,zone,now:new Date(now).toISOString(),dialogues:dialogues.length,
    definitions:'Охват — доля ожидаемых быстрых запросов, получивших локальный ответ. Точность быстрых ответов учитывает дату, источник, содержимое и отсутствие дублей. При выключенном режиме для всех запросов ожидается агент.',
    conditions:'Один прогрев на режим. От подачи финального текста до события с ответом, только успешные запросы. Ближайший верхний ранг. SQLite в памяти, без сети, задержек модели и подготовки БД. Обычный маршрут измеряет доставку и ответ синтетического Secretary.',
    modes:modes.map(report)}));
  if (modes.some(s=>s.leaks || s.duplicates || s.missing)) process.exitCode = 1;
  return outcomes;
}

// Сценарий запускается отдельным процессом. Отсутствие пути исключает случайное чтение выборки.
if (!process.argv[2]) throw Error('Укажите путь к JSON с диалогами');
const home = mkdtempSync(join(tmpdir(),'bench-dialogues-'));
process.env.HOME = home;
Date.now = () => now;
try {
  const dialogues:Query[][] = await Bun.file(process.argv[2]).json();
  if (!Array.isArray(dialogues) || !dialogues.length ||
      !dialogues.every(d=>Array.isArray(d) && d.length && d.every(valid))) throw Error('Неверный формат');
  const text = await bench(home,dialogues);
  if (process.argv[3]) {
    const data = await Bun.file(process.argv[3]).json();
    const hash = new Bun.CryptoHasher('sha256').update(await Bun.file(process.argv[2]).bytes()).digest('hex');
    if (hash!==data.inputSha256 || data.samples.length!==dialogues.length) throw Error('Другая выборка');
    const notes = dialogues.map((dialog,i)=>dialog.map((q,j)=>{
      const sample=data.samples[i][j];
      if (data.samples[i].length!==dialog.length || q.text!==sample.reference || typeof sample.transcript!=='string')
        throw Error('Несовпадение ходов');
      return {...q,text:sample.transcript.trim() ? '[Голосовое 0:03] '+sample.transcript : ''};
    }));
    const voice = await bench(home,notes,'voice-note');
    const finals=dialogues.map((dialog,i)=>dialog.map((q,j)=>({...q,text:data.samples[i][j].transcript})));
    const calls=await bench(home,finals,'call-final');
    console.log(JSON.stringify({asr:data.summary,paired:text.length,
      noteCallDifferences:voice.filter((r,i)=>r.fast!==calls[i].fast || r.ok!==calls[i].ok).length,
      changedRoute:text.filter((r,i)=>r.fast!==voice[i].fast).length,
      lost:text.filter((r,i)=>r.ok && !voice[i].ok).length,
      gained:text.filter((r,i)=>!r.ok && voice[i].ok).length}));
  }
} catch {
  console.error('Замер прерван. Проверьте формат диалогов, готовность Session и изоляцию публикаций.');
  process.exitCode = 1;
} finally { rmSync(home,{recursive:true,force:true}); }
