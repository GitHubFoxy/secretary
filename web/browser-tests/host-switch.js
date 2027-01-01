import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({executablePath:'/usr/bin/chromium'});
try {
  const page = await browser.newPage({serviceWorkers:'block'});
  const writes = [], sockets = [];
  let active = 'A', saved = false;
  await page.routeWebSocket('**/*', ws => {
    const host = active;
    sockets.push(ws);
    ws.onMessage(raw => {
      const command = JSON.parse(raw);
      if (saved && host === 'B' && command.type === 'draft') return;
      if (['send','draftSave'].includes(command.type)) {
        writes.push({host,...command});
        if (sockets.length === 1) return; // lost ACK
      }
      ws.send(JSON.stringify({type:'reply',requestId:command.requestId,
        messages:[{cursor:2,kind:'agent',text:'Account '+host}],queue:[],apps:[],notes:[],text: saved && command.type === 'draft' ? 'Saved on A' : ''}));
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
    if (process.env.TEST_HOSTED && n === 2) {
      ws.send(JSON.stringify({type:'message',sessionId:1,message:{cursor:3,kind:'agent',text:'Foreign before hello'}}));
    }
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
  assert.equal(await page.getByText('Foreign before hello').count(), 0);
  active = 'A';
  await page.getByText('Проверить подключение').click();
  await hello(3);
  await waitFor(()=>writes.some(w=>w.text==='Private draft') && writes.filter(w=>w.type==='send').length===2);
  assert(writes.every(w=>w.host==='A'));
  assert.equal(new Set(writes.filter(w=>w.type==='send').map(w=>w.clientMessageId)).size,1);
  assert.equal(await input.inputValue(),'Private draft');
  // Start with a clean delivery queue and a draft already committed on A.
  saved = true;
  await page.reload();
  await hello(4);
  await page.waitForFunction(()=>document.querySelector('#message')?.value === 'Saved on A');
  active = 'B';
  await sockets[3].close();
  await hello(5);
  const locked = page.getByText('Подключён другой Host');
  await locked.or(page.getByText('Account B',{exact:true})).first().waitFor({timeout:4000});
  if (!await locked.isVisible()) {
    assert.equal(await input.inputValue(),'');
    await input.press('Enter');
  }
  assert(!writes.some(w=>w.host==='B'));
  // Cookie switches to B while the WebSocket and the open profile still belong to A.
  active = 'A';
  saved = false;
  await page.reload();
  await hello(6);
  await page.getByText('Account A',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Список сессий'}).click();
  await page.getByRole('button',{name:'Профиль', exact:true}).click();
  await page.getByRole('button',{name:/Указать имя|Изменить имя/}).click();
  const owner = page.locator('#owner-name');
  await owner.fill('ALFA');
  active = 'B';
  await page.route('**/settings/owner', route => route.request().headers()['x-secretary-host'] !== active
    ? route.fulfill({status:409, headers:{'X-Secretary-Host-Mismatch':'1'}, body:'Подключён другой Host'}) : route.fulfill({json:{name:'ALFA'}}));
  const put = page.waitForRequest(r => r.url().endsWith('/settings/owner') && r.method() === 'PUT');
  await owner.press('Enter');
  assert.equal((await put).headers()['x-secretary-host'], 'A');
  await page.getByText(/Не удалось сохранить.*Подключён другой Host/).waitFor();
  await page.getByRole("dialog",{name:"Подключён другой Host"}).waitFor({timeout:2000});
  console.log('Host switch protected');
  if (process.env.TEST_HOSTED) {
    await page.evaluate(() => {
      sessionStorage.setItem('secretary:codex-reset-attempt', 'legacy');
      sessionStorage.setItem('secretary:codex-reset-attempt:A', 'pending-A');
    });
    for (const [n, host] of [[7,'B'],[8,'A']]) {
      active = host;
      await page.reload();
      await hello(n);
      await page.getByText('Account '+host,{exact:true}).waitFor();
      await page.getByRole('button',{name:'Список сессий'}).click();
      await page.getByRole('button',{name:'Лимиты',exact:true}).click();
      await page.getByText('Лимиты',{exact:true}).first().waitFor();
      assert.equal(await page.getByText('Повторить запрос',{exact:true}).count(), Number(host === 'A'));
    }
  }
} finally { await browser.close(); }

async function waitFor(condition) {
  const deadline = Date.now()+6000;
  while (!condition()) {
    assert(Date.now()<deadline,'Timed out waiting for '+condition);
    await new Promise(resolve=>setTimeout(resolve,20));
  }
}
