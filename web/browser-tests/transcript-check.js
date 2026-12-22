// PLAYWRIGHT=/path/to/playwright-core/index.mjs node web/browser-tests/transcript-check.js /tmp/web-dist
import assert from 'node:assert/strict';
import { join } from 'node:path';
const {chromium} = await import(process.env.PLAYWRIGHT || 'playwright-core');
const browser = await chromium.launch({executablePath:'/usr/bin/chromium', args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']});
try {
  for (const width of [320, 1280]) {
    const page = await browser.newPage({viewport:{width,height:640}, serviceWorkers:'block'});
    page.setDefaultTimeout(5000);
    const calls = [
      {kind:'call', cursor:1, callId:'first', durationMs:90999,hasTurns:false},
      {kind:'call', cursor:3, callId:'second', durationMs:null,hasTurns:true},
    ];
    const starts = [], ends = [], queried = [];
    let publish, socket;
    const first = Promise.withResolvers(), second = Promise.withResolvers(), ended = Promise.withResolvers();
    await page.routeWebSocket('**/*', ws => {
      socket = ws;
      publish = msg => ws.send(JSON.stringify(msg));
      ws.onMessage(data => {
        const {type, requestId, callId, refreshCalls, before} = JSON.parse(data);
        if (type === 'read' && before === 1) {
          publish({type:'message',sessionId:1,message:{...calls[1],durationMs:4000}});
          publish({type:'callChanged',sessionId:1,callId:'first'});
          return publish({type:'reply',requestId,messages:[],queue:[],hasMore:false});
        }
        if (type === 'read' && refreshCalls?.includes('aborted')) {
          return publish({type:'reply', requestId, messages:[{kind:'user',cursor:7,text:'После подключения'}],
            refreshedCalls:[{callId:'aborted',durationMs:null,interrupted:true,hasTurns:true}],queue:[]});
        }
        if (type === 'callStart') {
          starts.push(callId);
          (starts.length === 1 ? first : second).resolve();
        }
        if (type === 'callEnd') { ends.push(callId); ended.resolve(); }
        if (type === 'callTranscript') {
          queried.push(callId);
          if (queried.length === 1) return publish({type:'error', requestId, message:'offline'});
          if (queried.length === 2) return publish({type:'reply',requestId,messages:[{role:'user',text:'Вопрос first'}]});
          return publish({type:'reply', requestId, messages:[{role:'user',text:'Вопрос ' + callId}, {role:'assistant',text:'Ответ ' + callId}]});
        }
        publish({type:'reply', requestId, hasMore:type === 'read', messages:[calls[0], {kind:'user',cursor:2,text:'Обычное сообщение'},calls[1],{kind:'call', cursor:4, callId:'late', durationMs:6000, hasTurns:false}, {kind:'call',cursor:5,callId:'aborted',interrupted:true,durationMs:null,hasTurns:false}], queue:[], apps:[], notes:[], text:'', draft:''});
      });
      publish({type:'hello'});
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
    await button('Голосовой звонок · 0:04').waitFor();
    await button('Повторить').click();
    const modal = page.getByRole('dialog');
    await modal.getByText('Вопрос first').waitFor();
    publish({type:'callChanged',sessionId:1,callId:'first'});
    await modal.getByText('Ответ first').waitFor();
    await page.keyboard.press('Escape');
    await modal.waitFor({state:'hidden'});
    publish({type:'message',sessionId:1,message:{...calls[1],durationMs:5000}});
    await button('Голосовой звонок · 0:05').click();
    await modal.getByText('Ответ second').waitFor();
    await modal.getByRole('button',{name:'Закрыть'}).click();
    await page.getByText('Обычное сообщение').waitFor();
    assert.deepEqual(queried,['first','first','first','second']);
    assert.equal(await button(/Голосовой звонок/).count(),2);
    const active = {kind:'call',cursor:6,callId:'active',durationMs:null,hasTurns:false};
    publish({type:'message',sessionId:1,message:active});
    const ongoing = button(/Голосовой звонок · идёт/);
    await ongoing.waitFor();
    assert.ok(await ongoing.isDisabled());
    publish({type:'message',sessionId:1,message:{...active,durationMs:0}});
    await ongoing.waitFor({state:'hidden'});
    publish({type:'callChanged',sessionId:1,callId:'late'});
    await button('Голосовой звонок · 0:06').click();
    await modal.getByText('Ответ late').waitFor();
    await modal.getByRole('button',{name:'Закрыть'}).click();
    assert.equal(await button(/Голосовой звонок/).count(),3);
    publish({type:'message',sessionId:1,message:{kind:'user',cursor:7,text:'Перед подключением'}});
    await page.getByText('Перед подключением').waitFor();
    await socket.close();
    await page.getByText('После подключения').waitFor();
    await button(/Голосовой звонок · прерван/).click();
    await modal.getByText('Ответ aborted').waitFor();
    await modal.getByRole('button',{name:'Закрыть'}).click();
    await button('Позвонить').click();
    const within = promise => Promise.race([promise, page.waitForTimeout(5000).then(() => assert.fail('Нет события звонка'))]);
    await within(first.promise);
    await socket.close();
    await within(second.promise);
    await button(/^Завершить звонок$/).click();
    await within(ended.promise);
    assert.equal(starts.length, 2);
    assert.notEqual(starts[0], starts[1]);
    assert.deepEqual(ends, [starts[1]]);
    await page.close();
  }
} finally { await browser.close(); }
