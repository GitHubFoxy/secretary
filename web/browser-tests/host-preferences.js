import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

// Pass builds with VITE_HOSTED=1 and VITE_HOSTED=0, in that order.
const browser = await chromium.launch({executablePath:'/usr/bin/chromium'});
try {
  for (const hosted of [true, false]) {
    const build = process.argv[hosted ? 2 : 3];
    const page = await browser.newPage({serviceWorkers:'block'});
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => {
      const {pathname} = new URL(route.request().url());
      if (pathname === '/' || pathname.startsWith('/assets/'))
        return route.fulfill({path:join(build,pathname === '/' ? 'index.html' : pathname)});
      return route.fulfill({json:{}});
    });
    const legacy = {
      'secretary-show-progress':'0','expanded-specialists':'[2]',
      'media-positions':'{"media:/files/7/test.wav":9}'
    };
    if (hosted) await page.addInitScript(values => {
      if (!sessionStorage.seeded) {
        Object.assign(localStorage,values);
        sessionStorage.seeded = '1';
      }
    },legacy);
    let host = 'A';
    await page.routeWebSocket('**/*', ws => {
      const replyHost = host;
      const sessions = [{id:1,secretary:true},{id:2,name:'Team'},{id:3,parent_id:2,name:'Worker'}]
        .map(s => ({...s,status:'idle',harness:'codex'}));
      const messages = [{cursor:2,kind:'agent',text:'Account '+host,files:[{id:7,name:'test.wav',type:'audio/wav',size:500}]}];
      const notes = [];
      ws.onMessage(raw => {
        const {requestId} = JSON.parse(raw);
        ws.send(JSON.stringify({type:'reply',requestId,messages,queue:[],apps:[],text:'',notes}));
      });
      ws.send(JSON.stringify({type:'hello',replyHost}));
      ws.send(JSON.stringify({type:'sessions',sessions}));
    });
    async function visit(next) {
      host = next;
      await page.goto('https://host.test/');
      await page.getByText('Account '+host,{exact:true}).waitFor();
    }
    async function check(next, expanded, seconds, change) {
      await visit(next);
      // Supply metadata without a codec or a network media source.
      const time = await page.locator('audio').evaluate((audio, change) => {
        Object.defineProperty(audio,'duration',{value:60});
        audio.dispatchEvent(new Event('loadedmetadata'));
        const restored = audio.currentTime;
        if (change) {
          audio.currentTime = 17;
          audio.dispatchEvent(new Event('pause'));
        }
        return restored;
      }, change);
      assert.equal(time,seconds);
      await page.getByRole('button',{name:'Список сессий'}).click();
      const workers = page.getByRole('button',{name:/Workers: 1/});
      assert.equal(await workers.getAttribute('aria-expanded'),String(expanded));
      if (change) await workers.click();
      await page.getByRole('button',{name:'Профиль',exact:true}).click();
      const progress = page.getByRole('switch',{name:'Показывать ход работы'});
      assert.equal(await progress.isChecked(),!expanded);
      if (change) await progress.click();
      // Cold start: the synthetic metadata event is only sent to the live player.
      if (!hosted) await page.evaluate(() => localStorage.removeItem('last-chat'));
    }
    await check('A',false,0,true);
    await check('B',!hosted,hosted ? 0 : 17,false);
    await check('A',true,17,false);
    if (hosted) {
      for (const [key,value] of Object.entries(legacy))
        assert.equal(await page.evaluate(k => localStorage.getItem(k),key),value);
    }
    assert.deepEqual(errors, []);
    await page.close();
    console.log('OK', build);
  }
} finally { await browser.close(); }
