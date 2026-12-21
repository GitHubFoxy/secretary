import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({executablePath:'/usr/bin/chromium'});
try {
  const page = await browser.newPage({serviceWorkers:'block'});
  const writes = [], sockets = [];
  let active = 'A';
  await page.routeWebSocket('**/*', ws => {
    const host = active;
    sockets.push(ws);
    ws.onMessage(raw => {
      const command = JSON.parse(raw);
      if (['send','draftSave'].includes(command.type)) {
        writes.push({host,...command});
        if (sockets.length === 1) return; // lost ACK
      }
      ws.send(JSON.stringify({type:'reply',requestId:command.requestId,
        messages:[{cursor:2,kind:'agent',text:'Account '+host}],queue:[],apps:[],notes:[],text:''}));
    });
  });
  await page.route('**/*', route => {
    const {pathname} = new URL(route.request().url());
    if (pathname === '/' || pathname.startsWith('/assets/'))
      return route.fulfill({path:join(process.argv[2],pathname === '/' ? 'index.html' : pathname)});
    return route.fulfill({json:{}});
  });
  async function hello(n) {
    await waitFor(()=>sockets.length >= n);
    const ws = sockets[n-1];
    ws.send(JSON.stringify({type:'hello', replyHost:active,messageReceipts:1,optimisticMessages:1}));
    ws.send(JSON.stringify({type:'sessions',sessions:[{id:1,secretary:true,status:'idle',harness:'codex'}]}));
  }
  await page.goto('https://host.test/');
  await hello(1);
  await page.getByText('Account A',{exact:true}).waitFor();
  const input = page.locator('#message');
  await input.fill('Private message');
  await input.press('Enter');
  await input.waitFor();
  await input.fill('Private draft');
  await waitFor(()=>writes.some(w=>w.type==='send'));
  active = 'B';
  await sockets[0].close();
  await hello(2);
  await page.getByText('Подключён другой Host').waitFor({timeout:3000});
  assert(!writes.some(w=>w.host==='B'));
  active = 'A';
  await page.getByText('Проверить подключение').click();
  await hello(3);
  await waitFor(()=>writes.some(w=>w.text==='Private draft') && writes.filter(w=>w.type==='send').length===2);
  assert(writes.every(w=>w.host==='A'));
  assert.equal(new Set(writes.filter(w=>w.type==='send').map(w=>w.clientMessageId)).size,1);
  assert.equal(await input.inputValue(),'Private draft');
  console.log('Host switch protected');
} finally { await browser.close(); }

async function waitFor(condition) {
  const deadline = Date.now()+6000;
  while (!condition()) {
    assert(Date.now()<deadline,'Timed out waiting for '+condition);
    await new Promise(resolve=>setTimeout(resolve,20));
  }
}
