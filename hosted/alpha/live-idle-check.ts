// Run with bun hosted/alpha/live-idle-check.ts in an isolated HOME. Loopback only.
// Use a real clock and WS transport in addition to deterministic unit tests.
import assert from 'node:assert/strict';
import { VoiceCalls } from '../../server/calls';
import { openDatabase } from '../../server/database';
import { Realtime } from '../../server/realtime';
import type { LiveTasks } from '../../server/live-tasks';

const epoch = performance.now();
const log = (event:string) => console.log(Math.round(performance.now()-epoch),event);
const packets: Buffer[][] = [];
let acknowledged = 0;
let opened = 0, closed = 0, concurrent = 0, peak = 0, requests = 0;
const provider = Bun.serve<{index:number}>({
  hostname:'127.0.0.1', port:0,
  fetch(req, server) {
    if (!server.upgrade(req,{data:{index:packets.length}})) return new Response(null,{status:400});
  },
  websocket:{
    open(ws) {
      ws.subscribe('reply');
      opened++;
      peak = Math.max(peak,++concurrent);
      packets.push([]);
      log('WS open ' + opened);
    },
    message(ws, raw) {
      const e = JSON.parse(String(raw));
      const i = ws.data.index;
      const send = (type:string, fields={}) => ws.send(JSON.stringify({type,...fields}));
      if (e.type === 'session.start') {
        log(e.type);
        setTimeout(()=>send('session.started'),300);
      } else if (e.type === 'session.input_audio.append') {
        packets[i].push(Buffer.from(e.audio,'base64'));
      } else if (e.type === 'session.close') {
        log(e.type);
        requests++;
        setTimeout(()=>{
          send('session.closed',{usage:{seconds:17}});
          acknowledged++;
          log('session.closed (synthetic usage)');
        },100);
      }
    },
    close() { assert.equal(acknowledged,closed+1); concurrent--; closed++; log('WS closed ' + closed); },
  },
});

const db = openDatabase(':memory:');
const calls = new VoiceCalls(db,()=>{});
const events:any[] = [];
const send = (event:object)=>events.push(event);
const cmd = {id:1,callId:crypto.randomUUID(),streamId:crypto.randomUUID(),model:'openai/gpt-live-1',voice:'default'};
const rt = new Realtime(calls,()=>{}, {
  SECRETARY_REALTIME_MODEL:cmd.model,SECRETARY_REALTIME_KEY:'fixture',
  SECRETARY_REALTIME_ENDPOINT:'wss://mock.invalid/v1/live/sessions',
},()=>new WebSocket('ws://127.0.0.1:'+provider.port),{list:()=>[{id:9,name:'Тест'}]} as unknown as LiveTasks);
async function until(condition:()=>boolean, ms:number) {
  const end = performance.now()+ms;
  while (!condition()) {
    assert(performance.now()<end, 'timeout');
    await Bun.sleep(20);
  }
}
try {
  calls.start(cmd,send);
  await rt.start(cmd,send);
  const stream = rt.stream(cmd,send);
  const silence = Buffer.alloc(1200).toString('base64');
  for (let n=0;n<40;n++) { stream.audio(silence); await Bun.sleep(25); }
  log('waiting before speech, sockets=' + opened);
  assert.equal(opened,0);
  for (let i=0;i<2;i++) {
    log('speech ' + (i+1));
    const input = Buffer.alloc(24000);
    for (let j=0;j<input.length/2;j++) {
      const value = Math.sin(j*(160+i*60)*2*Math.PI/24000);
      input.writeInt16LE(Math.round((7000+j/4)*value),j*2);
    }
    for (let n=0;n<input.length;n+=1200) {
      stream.audio(input.subarray(n,n+1200).toString('base64'));
      await Bun.sleep(25);
    }
    await until(()=>Buffer.concat(packets[i]??[]).includes(input.subarray(-480)),4000);
    const received = Buffer.concat(packets[i]);
    const start = received.indexOf(input);
    assert(start>=0,'speech clipped or discontinuous');
    assert.equal(received.lastIndexOf(input),start);
    log('received 500ms PCM intact');
    if (!i) {
      const reply = (type:string,delta:string) => provider.publish('reply',JSON.stringify({type,delta}));
      reply('session.input_transcript.delta','Проверка календаря');
      await Bun.sleep(2000);
      assert.equal(closed,0);
      reply('session.output_transcript.delta','Календарь открыт');
      reply('session.output_audio.delta',input.subarray(0,960).toString('base64'));
      await until(()=>events.some(e=>e.kind==='liveAudio'),1000);
      log('answer received, microphone muted');
      const quiet = performance.now();
      while (!closed && performance.now()-quiet < 20000) {
        reply('session.output_audio.delta',silence);
        await Bun.sleep(25);
      }
      assert(performance.now()-quiet >= 14500,'closed during a short pause');
      assert.equal(closed,1);
      rt.progress(9,'idle');
      await Bun.sleep(300);
      assert.equal(opened,1);
      assert.equal(events.at(-1)?.kind,'task');
      log('silent task update, no reconnect');
    }
  }
  rt.close(send);
  await until(()=>closed===2,5500);
  assert.equal(requests,2);
  assert.equal(peak,1);
  assert.equal(events.filter(e=>e.kind==='error').length,0);
  calls.end({...cmd,durationMs:Math.round(performance.now()-epoch)},send);
  assert.deepEqual(db.query('SELECT count(*) AS n FROM voice_calls').get(),{n:1});
  log('one call, two sockets, peak=1');
} finally {
  rt.close(send);
  provider.stop(true);
  db.close();
}
