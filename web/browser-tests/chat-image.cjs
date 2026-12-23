// node chat-image.cjs DIST SCREENSHOTS [sample.png]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const [, , dist, shots, sample] = process.argv;
const png = fs.readFileSync(sample || path.join(dist, 'icon-512.png'));
fs.mkdirSync(shots, {recursive:true});

async function check(browser, width, origin) {
  const touch = width < 600;
  const page = await browser.newPage({viewport:{width,height:width === 320 ? 640 : 844}, isMobile:touch, hasTouch:touch, serviceWorkers:'block'});
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const file = {id:'sample',name:'full.png',type:'image/png',size:png.length};
  const messages = [
    {kind:'agent',cursor:1,files:[{...file,id:'broken',name:'broken.png'},{...file,id:'doc',type:'application/pdf',name:'plan.pdf'}]},
    {kind:'user',cursor:2,text:'Покажи экран звонка',images:[]},
    {kind:'agent',cursor:3,files:[file]},
  ];
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/files/sample/full.png') return route.continue();
    if (url.pathname.includes('/broken/')) return route.fulfill({status:404});
    const asset = path.join(dist,url.pathname === '/' ? 'index.html' : url.pathname);
    return fs.existsSync(asset) ? route.fulfill({path:asset}) : route.fulfill({json:{}});
  });
  let socket, confirmSeen;
  const seen = [];
  const newReplySeen = new Promise(resolve => confirmSeen = resolve);
  await page.routeWebSocket('**/*', ws => {
    socket = ws;
    ws.onMessage(data => {
      const {type,requestId,cursor} = JSON.parse(data);
      if (type === 'replySeen') {
        seen.push(cursor);
        if (cursor === 4) confirmSeen();
      }
      ws.send(JSON.stringify({type:'reply',requestId,...(type === 'read' ? {messages,queue:[],hasMore:false} : {text:''})}));
    });
    ws.send(JSON.stringify({type:'hello',replyHost:'test',replyCursor:3}));
    ws.send(JSON.stringify({type:'sessions',sessions:[{id:1,secretary:true,harness:'codex',status:'idle'}]}));
  });
  const click = el => touch ? el.tap() : el.click();
  const shot = name => page.screenshot({path:path.join(shots,width+'-'+name+'.png')});
  await page.goto(origin);
  const preview = page.getByRole('button',{name:'Открыть изображение'});
  await page.locator('a[download="broken.png"]').waitFor();
  await page.locator('a[download="plan.pdf"]').waitFor();
  assert.equal(await page.locator('a[download="full.png"]').count(),0);
  await preview.scrollIntoViewIfNeeded();
  await shot('chat');
  await click(preview);
  const dialog = page.getByRole('dialog',{name:'Просмотр изображения'});
  await dialog.waitFor();
  const tap = (x,y) => touch ? page.touchscreen.tap(x,y) : page.mouse.click(x,y);
  await click(dialog.locator('img'));
  await click(dialog.getByRole('button',{name:'Увеличить'}));
  await tap(12,65);
  await click(dialog.getByRole('button',{name:'Сбросить масштаб'}));
  await page.mouse.move(12,65);
  await page.mouse.down();
  await page.mouse.move(100,75);
  await page.mouse.move(12,65);
  await page.mouse.up();
  await shot('viewer');
  assert.ok(await dialog.isVisible());
  await tap(12,65);
  await dialog.waitFor({state:'hidden'});
  await shot('dismissed');
  await click(preview);
  await dialog.waitFor();
  socket.send(JSON.stringify({type:'message',sessionId:1,message:{kind:'agent',cursor:4,text:'Новый ответ'}}));
  const reply = page.locator('[data-reply="4"]');
  await reply.waitFor();
  await reply.evaluate(row => row.scrollIntoView({block:'center'}));
  const link = dialog.getByText('Скачать оригинал');
  assert.equal(await link.count(),0);
  await click(dialog.getByRole('button',{name:'Действия с изображением'}));
  await link.waitFor();
  await shot('menu');
  assert.equal(await link.getAttribute('href'),'/files/sample/full.png?download');
  const [download] = await Promise.all([page.waitForEvent('download'),click(link)]);
  assert.equal(download.suggestedFilename(),'full.png');
  assert.deepEqual(fs.readFileSync(await download.path()),png);
  assert.equal(seen.includes(4),false);
  await click(dialog.getByRole('button',{name:'Закрыть'}));
  await Promise.race([newReplySeen, page.waitForTimeout(4000)]);
  assert.ok(seen.includes(4));
  if (touch) {
    const cdp = await page.context().newCDPSession(page);
    const box = await preview.boundingBox();
    const point = {x:box.x+box.width/2,y:box.y+box.height/2};
    const dispatch = (type,...touchPoints) => cdp.send('Input.dispatchTouchEvent',{type,touchPoints});
    await dispatch('touchStart',point);
    await dispatch('touchMove',{...point,y:point.y+60});
    await page.waitForTimeout(650);
    await dispatch('touchEnd');
    assert.equal(await dialog.count(),0);
    await preview.scrollIntoViewIfNeeded();
    const rect = await preview.boundingBox();
    await dispatch('touchStart',{x:rect.x+30,y:rect.y+50});
    await link.waitFor();
    await dispatch('touchEnd');
    await shot('hold');
    await click(dialog.getByRole('button',{name:'Скрыть меню'}));
    const fingers = dx => [ {x:width/2-dx,y:280}, {x:width/2+dx,y:280} ];
    await dispatch('touchStart',...fingers(25));
    for (let dx=30; dx<=90; dx+=10) await dispatch('touchMove',...fingers(dx));
    await dispatch('touchEnd');
    await page.waitForFunction(() => parseInt(document.querySelector('[aria-label="Сбросить масштаб"]').textContent) > 100);
    assert.equal(await link.count(),0);
  }
  assert.deepEqual(errors,[]);
  await page.close();
  console.log(width,'OK');
}
(async () => {
  const browser = await chromium.launch({executablePath:'/usr/bin/chromium'});
  const server = require('node:http').createServer((req,res) => {
    res.setHeader('Content-Type','image/png');
    if (req.url.endsWith('?download')) res.setHeader('Content-Disposition','attachment; filename="full.png"');
    res.end(png);
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  try { for (const width of [390,1280,320]) await check(browser,width,'http://127.0.0.1:'+server.address().port); }
  finally { server.close(); await browser.close(); }
})();
