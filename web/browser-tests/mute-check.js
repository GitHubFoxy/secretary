// PLAYWRIGHT=/path/to/playwright-core/index.mjs node web/browser-tests/mute-check.js /tmp/web-dist
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { preview } from 'vite';

const {chromium} = await import(process.env.PLAYWRIGHT || 'playwright-core');
const server = await preview({build:{outDir:process.argv[2]}, preview:{host:'127.0.0.1',port:5187,strictPort:true}});
const browser = await chromium.launch({executablePath:'/usr/bin/chromium', args:['--autoplay-policy=no-user-gesture-required']});
const model = {mode:'cascade',asr:'test-asr',llm:'test-llm',tts:'test-tts'};
const voice = 'test-voice';
const catalog = {
  asr:[{id:model.asr,name:'ASR'}], llm:[{id:model.llm,name:'LLM'}],
  tts:[{id:model.tts,name:'TTS',voices:[voice]}],
};

async function check(width) {
  const page = await browser.newPage({viewport:{width,height:640},serviceWorkers:'block'});
  page.setDefaultTimeout(15000);
  const events = new EventEmitter();
  const next = type => once(events, type, {signal:AbortSignal.timeout(15000)}).then(([cmd]) => cmd);
  const calls = [], starts = [], commits = [], played = [], errors = [];
  let socket, loseAck = false, frames = 0, canSendAudio = false;
  page.on('pageerror', error => errors.push(error));
  await page.routeWebSocket('**/*', ws => {
    socket = ws;
    canSendAudio = false;
    const publish = msg => ws.send(JSON.stringify(msg));
    ws.onMessage(data => {
      const cmd = JSON.parse(data);
      switch (cmd.type) {
        case 'callStart': calls.push(cmd.callId); break;
        case 'realtimeStart': starts.push(cmd); break;
        case 'realtimeAudio':
          if (!canSendAudio) errors.push('PCM replayed before new speech');
          frames++;
          if (cmd.streamId !== starts.at(-1)?.streamId || !cmd.audio) errors.push('invalid PCM stream');
          break;
        case 'realtimeCommit': commits.push(cmd); break;
        case 'realtimePlayed': played.push(cmd.turnId); break;
        case 'send': case 'callReceipt': case 'realtimeCancel': errors.push(cmd.type); break;
      }
      events.emit(cmd.type,cmd);
      if (cmd.type === 'realtimeCommit' && loseAck) {
        loseAck = false;
        return ws.close();
      }
      publish({type:'reply',requestId:cmd.requestId,messages:[],queue:[],apps:[],notes:[],text:'',draft:'',
        ...(cmd.type === 'cascadeCatalog' ? catalog : {})});
    });
    publish({type:'hello'});
    publish({type:'sessions',sessions:[{id:1,secretary:true,harness:'opencode',status:'running'}]});
  });
  await page.route('**/*', route => {
    const {pathname,hostname} = new URL(route.request().url());
    if (hostname !== '127.0.0.1') return route.abort();
    if (pathname === '/' || pathname.startsWith('/assets/') || pathname === '/build-version.json')
      return route.continue();
    if (pathname.startsWith('/voice')) errors.push(pathname);
    return route.fulfill({json:{}});
  });
  await page.addInitScript(({model,voice}) => {
    localStorage.setItem('secretary.call.route.v1', JSON.stringify({id:model,voice}));
    window.tracks = [];
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext();
      const destination = context.createMediaStreamDestination();
      const [track] = destination.stream.getAudioTracks();
      tracks.push(track);
      window.speak = continuous => {
        const tone = context.createOscillator();
        tone.frequency.value = 180;
        tone.connect(destination);
        tone.start();
        if (continuous) return;
        tone.stop(context.currentTime + 0.8);
        return new Promise(resolve => tone.onended = () => resolve());
      };
      return destination.stream;
    };
  }, {model,voice});

  const button = name => page.getByRole('button',{name,exact:true});
  const mute = button('Выключить микрофон'), unmute = button('Включить микрофон');
  const speak = async continuous => {
    await mute.waitFor();
    canSendAudio = true;
    await page.evaluate(hold => speak(hold), continuous);
  };
  async function phrase() {
    const committed = next('realtimeCommit');
    const before = frames;
    await speak(false);
    const cmd = await committed;
    assert(frames > before);
    assert.equal(cmd.callId,calls.at(-1));
    assert.equal(cmd.streamId,starts.at(-1).streamId);
    assert(cmd.turnId);
    return cmd;
  }
  async function answer({callId,streamId,turnId}) {
    const heard = next('realtimePlayed');
    const message = {type:'realtime',callId,streamId,turnId};
    socket.send(JSON.stringify({...message,kind:'audio',audio:Buffer.alloc(4800,1).toString('base64')}));
    socket.send(JSON.stringify({...message,kind:'done'}));
    assert.equal((await heard).turnId,turnId);
  }
  async function reconnect(called) {
    await called;
    await page.getByRole('button',{name:'Включить микрофон',exact:true,disabled:false}).waitFor();
    assert(await page.evaluate(() => tracks.every(track => track.readyState === 'ended')));
    const restarted = next('realtimeStart');
    await unmute.click();
    const cmd = await restarted;
    assert.equal(cmd.callId,calls.at(-1));
    assert.notEqual(cmd.streamId,starts.at(-2).streamId);
    await mute.waitFor();
  }

  await page.goto(server.resolvedUrls.local[0]);
  await button('Позвонить').click();

  // Streaming ASR has already received PCM, but VAD has not committed the phrase.
  const firstFrame = next('realtimeAudio'), stopped = next('realtimeStop');
  await speak(true);
  await firstFrame;
  await mute.click();
  assert.equal((await stopped).streamId,starts[0].streamId);
  assert(await page.evaluate(() => tracks[0].readyState === 'ended'));
  assert.equal(commits.length,0);
  await unmute.click();

  // Muting after commit must still allow the pending response to play once.
  const first = await phrase();
  await mute.click();
  await unmute.waitFor();
  const muted = frames;
  assert(await page.evaluate(() => !tracks.at(-1).enabled));
  await page.evaluate(() => speak(false));
  await answer(first);
  assert.equal(frames,muted);
  assert.equal(commits.length,1);
  await unmute.click();

  // Lose the socket during ASR, then lose the ACK for a complete turn.
  const partial = next('realtimeAudio'), reconnected = next('callStart');
  await speak(true);
  await partial;
  await socket.close();
  await reconnect(reconnected);
  assert.equal(commits.length,1);
  const afterLoss = next('callStart');
  loseAck = true;
  const uncertain = await phrase();
  await reconnect(afterLoss);
  assert.equal(commits.length,2);

  const last = await phrase();
  await answer(last);
  const ended = next('callEnd');
  await button('Завершить звонок').click();
  assert.equal((await ended).callId,calls.at(-1));
  assert.equal(calls.length,3);
  assert.equal(new Set(calls).size,3);
  assert.deepEqual(starts.map(cmd => cmd.callId),[calls[0],calls[0],calls[1],calls[2]]);
  assert.equal(new Set(starts.map(cmd => cmd.streamId)).size,4);
  for (const start of starts) {
    assert.deepEqual(start.model,model);
    assert.equal(start.voice,voice);
  }
  assert.deepEqual(commits.map(cmd => cmd.streamId),starts.slice(1).map(cmd => cmd.streamId));
  assert.deepEqual(played,[first.turnId,last.turnId]);
  assert(!played.includes(uncertain.turnId));
  assert.equal(new Set(commits.map(cmd => cmd.turnId)).size,3);
  assert.equal(await button('Повторить').count(),0);
  assert.deepEqual(errors,[]);
  await page.close();
  console.log(width,'Cascade mute, ASR disconnect, lost ACK, no replay OK');
}

try {
  for (const width of [320,1280]) await check(width);
} finally {
  await browser.close();
  await server.close();
}
