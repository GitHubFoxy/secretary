// PLAYWRIGHT=/path/to/playwright-core/index.mjs node web/browser-tests/mute-check.js /tmp/web-dist
import assert from 'node:assert/strict';
import { join } from 'node:path';
const {chromium} = await import(process.env.PLAYWRIGHT || 'playwright-core');
const browser = await chromium.launch({executablePath:'/usr/bin/chromium', args:['--autoplay-policy=no-user-gesture-required']});
try {
  for (const [width, scenario] of [[320,'mute'], [1280,'mute'], [320,'duringASR'], [1280,'lostAck'], [320,'notReceived']]) {
    let socket;
    const within = promise => Promise.race([promise, page.waitForTimeout(7500).then(() => assert.fail(scenario))]);
    const page = await browser.newPage({viewport:{width,height:640}, serviceWorkers:'block'});
    page.setDefaultTimeout(7500);
    const sent = [], delivered = Promise.withResolvers();
    await page.routeWebSocket('**/*', ws => {
      socket = ws;
      const publish = msg => ws.send(JSON.stringify(msg));
      ws.onMessage(data => {
        const cmd = JSON.parse(data);
        if (cmd.type === 'send') {
          sent.push(cmd);
          if (cmd.voice && ['lostAck','notReceived'].includes(scenario)) return ws.close();
          delivered.resolve();
        }
        if (cmd.type === 'callReceipt') {
          assert.equal(cmd.clientMessageId,sent[0].clientMessageId);
          return publish({type:'reply',requestId:cmd.requestId,received:scenario === 'lostAck'});
        }
        publish({type:'reply',requestId:cmd.requestId,smartTurn:false,messages:[],queue:[],apps:[],notes:[],text:'',draft:''});
      });
      publish({type:'hello'});
      publish({type:'sessions',sessions:[{id:1,secretary:true,harness:'opencode',status:'idle'}]});
    });
    let requests = 0;
    await page.route('**/*', async route => {
      const {pathname, hostname} = new URL(route.request().url());
      if (hostname !== '127.0.0.1') return route.abort();
      if (pathname === '/' || pathname.startsWith('/assets/') || pathname === '/build-version.json')
        return route.fulfill({path:join(process.argv[2], pathname === '/' ? 'index.html' : pathname)});
      if (pathname === '/voice') {
        if (++requests === 1 && ['mute','duringASR'].includes(scenario)) return;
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
        window.speak = () => {
          tone.start();
          tone.stop(context.currentTime + 1.2);
        };
        tracks.push(...destination.stream.getTracks());
        return destination.stream;
      };
    });
    await page.goto('http://127.0.0.1:5187/');
    const click = name => page.getByRole('button',{name,exact:true}).click();
    const speak = async () => {
      await page.getByRole('button',{name:'Выключить микрофон',exact:true,pressed:true}).waitFor();
      await page.evaluate(() => window.speak());
    };
    await click('Позвонить');
    const first = page.waitForRequest('**/voice');
    await speak();
    const req = await first;
    if (scenario === 'mute') {
      const aborted = page.waitForEvent('requestfailed',{predicate:r => r === req});
      await click('Выключить микрофон');
      await aborted;
      assert(await page.evaluate(() => tracks.length > 0 && tracks.every(t => t.readyState === 'ended')));
      assert.equal(sent.length,0);
      await click('Включить микрофон');
      await speak();
      await within(delivered.promise);
      await click('Выключить микрофон');
      assert.equal(requests,2);
      assert.equal(sent.length,1);
    } else {
      if (scenario === 'duringASR') await socket.close();
      await page.getByRole('button',{name:'Включить микрофон',exact:true,disabled:false}).waitFor();
      await click('Завершить звонок');
      const retry = page.getByRole('button',{name:'Повторить',exact:true});
      if (scenario === 'lostAck') {
        await page.getByText(/Доставка фразы/).waitFor({state:'hidden'});
        assert.equal(await retry.count(),0);
        assert.equal(sent.length,1);
      } else {
        await retry.click();
        await within(delivered.promise);
        assert.equal(sent.at(-1).voice,false);
        if (scenario === 'notReceived') {
          assert.equal(sent.length,2);
          assert.equal(sent[1].clientMessageId,sent[0].clientMessageId);
          assert.equal(requests,1);
        } else assert.equal(sent.length,1);
      }
    }
    assert.match(sent[0].text,/после включения/);
    console.log(width, scenario, 'OK');
    await page.close();
  }
} finally { await browser.close(); }
