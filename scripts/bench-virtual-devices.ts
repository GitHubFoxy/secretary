// bun scripts/bench-virtual-devices.ts [N=30]
// События Session в памяти, без WS и задержки модели. Один процесс с виртуальными
// устройствами, отдельная чистая Session на каждый замер. JSONL, время в мс.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Action = 'video' | 'cool';
type Mode = 'fast' | 'ordinary' | 'sequential';
const cases: {name:string; text:string; plan:Action[]}[] = [
  {name:'video', text:'Включи вот это видео с мака на телевизоре', plan:['video']},
  {name:'cool', text:'Включи кондиционер', plan:['cool']},
  {name:'compound', text:'Включи вот это видео с мака на телевизоре и кондиционер а то жарко', plan:['video','cool']},
];

function stats(ms:number[]) {
  const sorted = [...ms].sort((a,b) => a-b);
  const rank = (p:number) => +sorted[Math.ceil(p*sorted.length)-1].toFixed(3);
  return {n:ms.length, p50_ms:rank(.5), p95_ms:rank(.95)};
}

async function bench(n:number,baseline:boolean) {
  const { VirtualDevices } = await import('../server/virtual-devices');
  const { virtualRoom } = await import('../server/device-actions');
  const { openDatabase } = await import('../server/database');
  const { Sessions } = await import('../server/sessions');

  // Проверяем фактический план обоих путей, включая повторы и неожиданный fallback.
  // Наблюдатель живёт только в дочернем процессе и возвращает исходный Promise.
  const calls: {plan:Action[]; result:Promise<string>}[] = [];
  const run = VirtualDevices.prototype.run;
  VirtualDevices.prototype.run = function(plan,signal,authorized) {
    const actions = [...plan];
    const result = run.call(this,plan,signal,authorized);
    calls.push({plan:actions,result});
    return result;
  };

  async function trial({text,plan}:typeof cases[number], mode:Mode) {
    const fast = mode === 'fast';
    const db = openDatabase(':memory:');
    const folder = mkdtempSync(join(tmpdir(),'session-'));
    const reply = Promise.withResolvers<number>();
    const timer = setTimeout(() => reply.reject(Error('Нет ответа Session: '+mode+' '+text)), 30000);
    try {
      const devices = new VirtualDevices(['video','cool'],virtualRoom());
      const replies: {type:string; text:string}[] = [];
      let turns = 0;
      const sessions = new Sessions(db, {
        turns:{claude:async (options,input) => {
          turns++;
          try {
            assert(turns===1 && input.includes(text), 'Лишний ход или другой запрос');
            options.onSessionId(options.resumeId ?? crypto.randomUUID());
            options.onDispatching();
            options.onAccepted();
            const signal = AbortSignal.any([options.stop,options.interrupt]);
            const execute = (actions:Action[]) => devices.run(actions,signal,() => !signal.aborted);
            const result = mode==='sequential'
              ? [await execute([plan[0]]), await execute([plan[1]])].join('\n')
              : await execute([...plan]);
            options.onEvent({type:'result',result});
            return true;
          } catch (error) {
            reply.reject(error);
            return false;
          }
        }},
        onEvent(session,event) {
          if (session.id!==1 || (event.type!=='owner_reply' && event.type!=='result')) return;
          const at = performance.now();
          replies.push({type:event.type,text:event.type==='result' ? event.result : event.text});
          reply.resolve(at);
        },
        onChange() {}, async checkModel() {},
      });
      sessions.load(folder);
      sessions.setFastMode(baseline || fast);
      const session = sessions.get(1);
      const peer = () => {};
      const id = crypto.randomUUID();
      calls.length = 0;
      const start = performance.now();
      session.send(text, [], { inputFiles: [], clientMessageId: id, ownerInput: {peer} });
      // Session завершает ход после публикации, даже при ошибке адаптера.
      const at = await reply.promise.finally(() => new Promise<void>(resolve => setImmediate(resolve)));
      assert.equal(turns, fast ? 0 : 1, 'Неверный маршрут: '+mode+' '+text);
      assert.deepEqual(calls.map(c=>c.plan),mode==='sequential' ? plan.map(a=>[a]) : [plan]);
      const results = await Promise.all(calls.map(c=>c.result));
      const output = results.join(' ');
      if (plan.includes('video')) assert(output.includes('воспроизведение с позиции Helium подтверждено'));
      if (plan.includes('cool')) assert(output.includes('охлаждение подтверждено'));
      assert.deepEqual(replies,[{type:fast ? 'owner_reply' : 'result', text:results.join('\n')}]);
      assert(!session.busy && !session.queue.length);
      return at - start;
    } finally {
      clearTimeout(timer);
      db.close();
      rmSync(folder,{recursive:true,force:true});
    }
  }

  for (const scenario of cases) {
    const modes:Mode[] = baseline ? ['ordinary'] : ['fast','ordinary'];
    if (!baseline && scenario.plan.length>1) modes.push('sequential');
    const samples = {fast:[] as number[],ordinary:[] as number[],sequential:[] as number[]};
    for (let i=0;i<n;i++) {
      const order = modes.slice(i%modes.length).concat(modes.slice(0,i%modes.length));
      for (const mode of order) samples[mode].push(await trial(scenario,mode));
      console.log(JSON.stringify({scenario:scenario.name,round:i+1,order,
        ms:Object.fromEntries(order.map(mode=>[mode,samples[mode][i]]))}));
    }
    for (const mode of modes)
      console.log(JSON.stringify({scenario:scenario.name,mode,...stats(samples[mode])}));
    for (const mode of modes.filter(m=>m!=='ordinary')) {
      const delta = samples[mode].map((ms,i)=>ms-samples.ordinary[i]);
      console.log(JSON.stringify({scenario:scenario.name,delta:mode+'-ordinary',...stats(delta)}));
    }
  }
}

const n = Number(Bun.argv[2] ?? 30);
assert(Number.isSafeInteger(n) && n>=30, 'Нужно не менее 30 повторов');
if (Bun.argv[3]==='--child') {
  assert(process.env.SECRETARY_FAST_VIRTUAL==='1' && process.env.SECRETARY_FAST_ALLOW==='video,cool');
  await bench(n,Bun.argv[4]==='--baseline');
} else {
  const home = mkdtempSync(join(tmpdir(),'bench-virtual-'));
  try {
    const child = Bun.spawn([process.execPath,import.meta.path,String(n),'--child',Bun.argv[3] ?? ''],{
      cwd:home, stdout:'inherit', stderr:'inherit',
      env:{HOME:home,TMPDIR:home,SECRETARY_HARNESSES:'claude',
        SECRETARY_FAST_VIRTUAL:'1',SECRETARY_FAST_ALLOW:'video,cool'},
    });
    process.exitCode = await child.exited;
  } finally { rmSync(home,{recursive:true,force:true}); }
}
