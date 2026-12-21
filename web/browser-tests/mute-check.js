// PLAYWRIGHT=/path/to/playwright-core/index.mjs node web/browser-tests/mute-check.js /tmp/web-dist
import assert from 'node:assert/strict';
import { join } from 'node:path';
const {chromium} = await import(process.env.PLAYWRIGHT || 'playwright-core');
const browser = await chromium.launch({executablePath:'/usr/bin/chromium', args:['--autoplay-policy=no-user-gesture-required']});
try {
  for (const width of [320,1280]) {
    const page = await browser.newPage({viewport:{width,height:640}, serviceWorkers:'block'});
    page.setDefaultTimeout(7500);
    const sent = [], delivered = Promise.withResolvers();
    await page.routeWebSocket('**/*', ws => {
      const publish = msg => ws.send(JSON.stringify(msg));
      ws.onMessage(data => {
        const cmd = JSON.parse(data);
        if (cmd.type === 'send') { sent.push(cmd); delivered.resolve(); }
        publish({type:'reply',requestId:cmd.requestId,smartTurn:false,messages:[],queue:[],apps:[],notes:[],text:'',draft:''});
      });
      publish({type:'sessions',sessions:[{id:1,secretary:true,harness:'opencode',status:'idle'}]});
    });
    let requests = 0;
    await page.route('**/*', async route => {
      const {pathname, hostname} = new URL(route.request().url());
      if (hostname !== '127.0.0.1') return route.abort();
      if (pathname === '/' || pathname.startsWith('/assets/') || pathname === '/build-version.json')
        return route.fulfill({path:join(process.argv[2], pathname === '/' ? 'index.html' : pathname)});
      if (pathname === '/voice') {
        if (++requests === 1) return;
        return route.fulfill({json:{text:'после включения'}});
      }
      return route.fulfill({json:{}});
    });
    await page.addInitScript(() => {
      window.tracks = [];
      navigator.mediaDevices.getUserMedia = async () => {
        const context = new AudioContext();
        const destination = context.createMediaStreamDestination();
        const tone = context.createOscillator();
        tone.frequency.value = 180;
        tone.connect(destination);
        tone.start(context.currentTime + 0.1);
        tone.stop(context.currentTime + 0.85);
        tracks.push(...destination.stream.getTracks());
        return destination.stream;
      };
    });
    await page.goto('http://127.0.0.1:5187/');
    const click = name => page.getByRole('button',{name,exact:true}).click();
    const first = page.waitForRequest('**/voice');
    await click('Позвонить');
    const req = await first;
    const aborted = page.waitForEvent('requestfailed',{predicate:r => r === req});
    await click('Выключить микрофон');
    await aborted;
    assert(await page.evaluate(() => tracks.length > 0 && tracks.every(t => t.readyState === 'ended')));
    assert.equal(sent.length,0);
    await click('Включить микрофон');
    await Promise.race([delivered.promise, page.waitForTimeout(7500).then(() => assert.fail('Нет реплики после включения'))]);
    await click('Выключить микрофон');
    assert.equal(requests,2);
    assert.equal(sent.length,1);
    assert.match(sent[0].text,/после включения/);
    await page.close();
  }
} finally { await browser.close(); }
