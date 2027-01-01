// node browser-tests/node-images.js <каталог временной сборки>
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';

for (const mobile of [false, true]) test(`Лимит фото при переподключении Node, mobile=${mobile}`, async t => {
  const browser = await chromium.launch({executablePath:'/usr/bin/chromium', args:['--disable-background-networking']});
  t.after(() => browser.close());
  const page = await browser.newPage({serviceWorkers:'block', isMobile:mobile, hasTouch:mobile,
    viewport:mobile ? {width:390, height:844} : {width:1440, height:900}});
  page.setDefaultTimeout(15000);
  const sent = [];
  let update;
  await page.route('**/*', route => {
    const {pathname} = new URL(route.request().url());
    if (pathname === '/' || pathname.startsWith('/assets/') || pathname === '/build-version.json')
      return route.fulfill({path:join(process.argv[2], pathname === '/' ? 'index.html' : pathname)});
    return route.fulfill({json:{}});
  });
  await page.routeWebSocket('**/ws', ws => {
    const emit = event => ws.send(JSON.stringify(event));
    ws.onMessage(data => {
      const cmd = JSON.parse(data);
      if (cmd.type === 'send') {
        sent.push(cmd);
        if (sent.length === 1) {
          update(4);
          return emit({type:'error', requestId:cmd.requestId, nodeImagesRejected:true, message:'Node сменилась, лимит 4'});
        }
      }
      emit({type:'reply', requestId:cmd.requestId, text:'', messages:[], queue:[]});
    });
    update = (maxImages, online=true) => emit({type:'nodes', nodes:[
      {id:'n', name:'Laptop', harnesses:['codex'], online, maxImages},
    ]});
    emit({type:'hello'});
    update(4);
    emit({type:'sessions', sessions:[{id:2, name:'Remote', status:'idle', harness:'codex', node_id:'n', folder:'/remote'}]});
  });
  await page.goto('http://localhost/');
  const area = page.locator('#message');
  const files = Array.from({length:20}, (_,i) => ({name:i+'.png', mimeType:'image/png',
    buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')}));
  async function add(batch) {
    await page.getByRole('button', {name:'Прикрепить', exact:true}).click();
    await page.locator('input[multiple]').first().setInputFiles(batch);
  }
  const previews = page.locator('button[aria-label="Разметить изображение"] img');
  const send = () => page.locator('button[title="Отправить"]').click();
  await area.fill('подпись');
  await add(files.slice(0,4));
  await previews.nth(3).waitFor({state:'attached'});
  await add(files.slice(4,5));
  await page.getByText(/Лимит изображений.*4.*5/).waitFor();
  assert.equal(await previews.count(),4);
  update(20);
  await add(files.slice(4));
  await previews.nth(19).waitFor({state:'attached'});
  update(undefined,false);
  await page.getByText('Laptop · Не в сети', {exact:true}).waitFor();
  await send();
  await page.getByText(/подключите удалённую машину с Codex/).waitFor();
  update(4);
  await page.getByText('Laptop · В сети', {exact:true}).waitFor();
  await send();
  await page.getByText(/Лимит изображений.*4.*20/).waitFor();
  assert.equal(sent.length,0);
  assert.equal(await area.inputValue(),'подпись');
  assert.deepEqual(await previews.evaluateAll(all => all.map(i => i.alt)),files.map(f => f.name));
  update(20);
  await send();
  await page.waitForFunction(() => !document.querySelector('#message').value);
  await page.getByText('Node сменилась, лимит 4').waitFor();
  await page.getByRole('button', {name:'Повторить', exact:true}).click();
  await page.getByText(/Лимит изображений.*4.*20/).waitFor();
  assert.equal(sent.length,1);
  await page.getByText('Вернуть в поле ввода').click();
  await previews.nth(19).waitFor({state:'attached'});
  assert.equal(await area.inputValue(),'подпись');
  assert.deepEqual(await previews.evaluateAll(all => all.map(i => i.alt)),files.map(f => f.name));
  update(20);
  await send();
  await page.waitForFunction(() => !document.querySelector('#message').value);
  assert.equal(sent.length,2);
  assert.equal(sent[0].images.length,20);
  assert.equal(sent[0].text,'подпись');
});
