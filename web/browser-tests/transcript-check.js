// PLAYWRIGHT=/path/to/playwright-core/index.mjs node web/browser-tests/transcript-check.js /tmp/web-dist
import assert from 'node:assert/strict';
import { join } from 'node:path';
const {chromium} = await import(process.env.PLAYWRIGHT || 'playwright-core');
const browser = await chromium.launch({executablePath:'/usr/bin/chromium'});
try {
  for (const width of [320, 1280]) {
    const page = await browser.newPage({viewport:{width,height:640}, serviceWorkers:'block'});
    page.setDefaultTimeout(5000);
    const calls = [
      {kind:'call', cursor:1, callId:'first', durationMs:90999},
      {kind:'call', cursor:3, callId:'second', durationMs:4000},
    ];
    let queried = [], publish;
    await page.routeWebSocket('**/*', ws => {
      publish = msg => ws.send(JSON.stringify(msg));
      ws.onMessage(data => {
        const {type, requestId, callId} = JSON.parse(data);
        if (type === 'callTranscript') {
          queried.push(callId);
          if (queried.length === 1) return publish({type:'error', requestId, message:'offline'});
          return publish({type:'reply', requestId, messages:[{role:'user',text:'Вопрос ' + callId}, {role:'assistant',text:'Ответ ' + callId}]});
        }
        publish({type:'reply', requestId, messages:[calls[0], {kind:'user',cursor:2,text:'Обычное сообщение'},calls[1]], queue:[], apps:[], notes:[], text:'', draft:''});
      });
      publish({type:'sessions',sessions:[{id:1,secretary:true,harness:'opencode',status:'idle'}]});
    });
    await page.route('**/*', route => {
      const {pathname, hostname} = new URL(route.request().url());
      if (hostname !== '127.0.0.1') return route.abort();
      if (pathname === '/' || pathname.startsWith('/assets/') || pathname === '/build-version.json')
        return route.fulfill({path:join(process.argv[2], pathname === '/' ? 'index.html' : pathname)});
      return route.fulfill({json:{}});
    });
    await page.goto('http://127.0.0.1:5187/');
    const button = name => page.getByRole('button',{name});
    await button('Голосовой звонок · 1:30').click();
    await button('Повторить').click();
    const modal = page.getByRole('dialog');
    await modal.getByText('Вопрос first').waitFor();
    await modal.getByText('Ответ first').waitFor();
    await page.keyboard.press('Escape');
    await modal.waitFor({state:'hidden'});
    publish({type:'message',sessionId:1,message:{...calls[1],durationMs:5000}});
    await button('Голосовой звонок · 0:05').click();
    await modal.getByText('Ответ second').waitFor();
    await modal.getByRole('button',{name:'Закрыть'}).click();
    await page.getByText('Обычное сообщение').waitFor();
    assert.deepEqual(queried,['first','first','second']);
    assert.equal(await button(/Голосовой звонок/).count(),2);
    await page.close();
  }
} finally { await browser.close(); }
