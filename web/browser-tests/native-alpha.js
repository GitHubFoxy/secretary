// Run against a Vite --mode native-alpha build. No external traffic or metered calls.
import assert from 'node:assert/strict';
import { preview } from 'vite';
const server = await preview({build:{outDir:process.argv[2]},preview:{host:'127.0.0.1',port:5187,strictPort:true}});
const {chromium} = await import(process.env.PLAYWRIGHT || 'playwright-core');
const browser = await chromium.launch({executablePath:'/usr/bin/chromium', args:['--autoplay-policy=no-user-gesture-required']});
try {
  for (const width of [360,1280]) for (const available of [false,true]) {
    const page = await browser.newPage({viewport:{width,height:760},serviceWorkers:'block'});
    page.setDefaultTimeout(15000);
    let frames = 0, stream, resumed, stopped = 0;
    const errors = [], starts = [], audio = Promise.withResolvers();
    page.on('pageerror', e => errors.push(e.message));
    const model = 'openai/gpt-live-1';
    await page.routeWebSocket('**/*', ws => {
      const send = msg => ws.send(JSON.stringify(msg));
      ws.onMessage(data => {
        const cmd = JSON.parse(data);
        if (cmd.type === 'realtimeStart') {
          starts.push(cmd.model);
          stream = {type:'realtime',streamId:cmd.streamId,callId:cmd.callId};
        }
        if (cmd.type === 'realtimeStop') stopped++;
        if (['send','speechWarm','speech'].includes(cmd.type)) errors.push(cmd.type);
        send({type:'reply',requestId:cmd.requestId,models:available ? [{id:model,voices:['default']}] : [],
          messages:[],queue:[],apps:[],notes:[],text:'',draft:''});
        if (cmd.type === 'realtimeAudio') {
          assert.equal(cmd.streamId,stream.streamId);
          assert.equal(cmd.callId,stream.callId);
          frames++;
          audio.resolve();
          resumed?.resolve();
        }
      });
      send({type:'hello'});
      send({type:'sessions',sessions:[{id:1,secretary:true,harness:'opencode',status:'idle'}]});
    });
    await page.route('**/*', route => {
      const {pathname, hostname} = new URL(route.request().url());
      if (hostname !== '127.0.0.1') return route.abort();
      if (pathname === '/' || pathname.startsWith('/assets/'))
        return route.continue();
      if (pathname === '/voice' || pathname === '/voice/turn') errors.push(pathname);
      return route.fulfill({json:{}});
    });
    await page.addInitScript(() => {
      window.tracks = [];
      navigator.mediaDevices.getUserMedia = async () => {
        const ctx = new AudioContext();
        const dest = ctx.createMediaStreamDestination();
        const tone = ctx.createOscillator();
        tone.connect(dest);
        tone.start();
        tracks.push(...dest.stream.getTracks());
        return dest.stream;
      };
    });
    await page.goto('http://127.0.0.1:5187/');
    const button = name => page.getByRole('button',{name,exact:true});
    await button('Позвонить').click();
    if (available) {
      await Promise.race([audio.promise,page.waitForTimeout(4500).then(()=>assert.fail('no PCM'))]);
      await button('Выключить микрофон').click();
      await page.waitForFunction(()=>tracks.length && tracks.every(t=>!t.enabled));
      await page.waitForTimeout(100);
      const muted = frames;
      await page.waitForTimeout(350);
      assert.equal(frames,muted);
      assert.equal(stopped,0);
      resumed = Promise.withResolvers();
      await button('Включить микрофон').click();
      await page.waitForFunction(()=>tracks.length === 1 && tracks[0].enabled);
      await Promise.race([resumed.promise,page.waitForTimeout(3000).then(()=>assert.fail('no PCM after unmute'))]);
      assert(frames>muted);
      assert.equal(stopped,0);
    } else {
      await page.getByText(/Сохранённая модель или голос недоступны/).waitFor();
      assert.equal(await button('Перейти на каскад').count(),0);
      assert.equal(await page.evaluate(()=>tracks.length),0);
    }
    await button('Завершить звонок').click();
    await button('Позвонить').waitFor();
    assert(await page.evaluate(()=>tracks.every(t=>t.readyState==="ended")));
    assert.deepEqual(starts,available?[model]:[]);
    assert.deepEqual(errors,[]);
    await page.close();
    console.log(width, available?'native PCM OK':'no fallback OK');
  }
} finally { await browser.close(); await server.close(); }
