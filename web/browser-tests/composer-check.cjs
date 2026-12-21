// Запуск с внешним playwright-core и Chromium: node composer-check.cjs <каталог временной сборки>
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');

async function check(browser, mobile) {
  const page = await browser.newPage({
    serviceWorkers: "block",
    viewport: mobile ? {width:390, height:844} : {width:1440, height:900},
    hasTouch: mobile, isMobile: mobile,
  });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  let remote, attempts = 0;
  const otherSent = Promise.withResolvers();
  const drafts = new Map(), sent = [];
  const voiceSent = Promise.withResolvers();
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/voice' && new URL(page.url()).searchParams.get('session') === '2')
      return route.fulfill({json:{text:'Запись второго чата'}});
    if (url.pathname === '/voice') return route.fulfill(++attempts === 1 ? {status:503,body:'Повторите распознавание'} : {json:{text:'Мой комментарий'}});
    if (url.pathname === '/files') return route.fulfill({json:{id:'photo'}});
    if (url.pathname !== '/' && !url.pathname.startsWith('/assets/') && url.pathname !== '/build-version.json') return route.fulfill({json:{}});
    if (url.pathname === '/') return route.fulfill({
      path:path.join(process.argv[2], 'index.html'),
      headers:{'Content-Security-Policy':"img-src 'self' data: blob:; connect-src 'self' ws: wss:"},
    });
    return route.fulfill({path:path.join(process.argv[2], url.pathname)});
  });
  await page.routeWebSocket('**/ws', socket => {
    remote = socket;
    socket.onMessage(data => {
      const c = JSON.parse(data);
      if (c.type === 'draftSave') drafts.set(c.id, c.text);
      if (c.type === 'send' && c.id === 2) otherSent.resolve(c);
      else if (c.type === 'send') sent.push(c);
      if (c.type === 'send' && attempts) voiceSent.resolve();
      socket.send(JSON.stringify({type:'reply', requestId:c.requestId, text:drafts.get(c.id) || '', messages:[], queue:[], hasMore:false}));
    });
    socket.send(JSON.stringify({type:'hello'}));
    socket.send(JSON.stringify({type:'sessions', sessions:[
      {id:1, secretary:true, name:'History', status:'running', harness:'codex'},
      {id:2, name:'Other', status:'idle', harness:'codex'},
    ]}));
  });
  await page.goto('http://localhost/');
  const area = page.locator('#message');
  const button = label => page.getByRole('button', {name:label, exact:true});
  const mic = button('Голосовое сообщение');
  await page.waitForSelector('#message:not(:disabled)');
  const paste = () => area.evaluate(t => {
    const data = new DataTransfer();
    const png = document.createElement('canvas').toDataURL().split(',')[1];
    data.items.add(new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], 'photo.png', {type:'image/png'}));
    t.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data}));
  });
  await area.fill('Моя подпись');
  await paste();
  const thumbnail = button('Разметить изображение');
  const canvas = page.locator('dialog[open] canvas');
  if (mobile) {
    const original = await thumbnail.locator('img').getAttribute('src');
    const touch = await page.context().newCDPSession(page);
    for (let i = 0; i < 3; i++) {
      await thumbnail.tap();
      await canvas.waitFor();
      const bounds = await canvas.boundingBox();
      for (const [type, dx] of [['touchStart', -30], ['touchMove', 30], ['touchEnd', 0]]) {
        const point = {x:bounds.x + bounds.width/2 + dx, y:bounds.y + bounds.height/2};
        await touch.send('Input.dispatchTouchEvent', {type, touchPoints:type === 'touchEnd' ? [] : [point]});
      }
      await page.locator('dialog[open] button[aria-label="Отменить штрих"]:enabled').waitFor();
      await page.locator('dialog[open] button[aria-label="Закрыть"]').tap();
      await canvas.waitFor({state:'detached'});
      assert.equal(await thumbnail.locator('img').getAttribute('src'), original);
      assert.equal(await area.inputValue(), 'Моя подпись');
    }
    await touch.detach();
  }
  await thumbnail[mobile ? 'tap' : 'click']();
  await canvas.waitFor();
  await canvas[mobile ? 'tap' : 'click']();
  await button('Готово')[mobile ? 'tap' : 'click']();
  await canvas.waitFor({state:'detached'});
  assert.equal(await area.inputValue(), 'Моя подпись');
  const red = await button('Разметить изображение').locator('img').evaluate(async image => {
    await image.decode();
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.drawImage(image, 0, 0);
    return ctx.getImageData(150,75,1,1).data[0];
  });
  assert(red > 220);
  const finish = button('Отправить голосовое сообщение');
  const switchChat = async id => {
    await page.evaluate(id => {
      history.pushState(null, '', '?session=' + id);
      dispatchEvent(new PopStateEvent('popstate'));
    }, id);
    await page.getByRole('heading', {name:id === 2 ? 'Other' : 'History'}).waitFor();
  };
  await switchChat(2);
  await mic.click();
  await finish.waitFor();
  await page.waitForTimeout(1000);
  await finish.click();
  const other = await Promise.race([otherSent.promise, new Promise((_, reject) => setTimeout(() => reject(Error('Нет голоса второго чата')), 5000).unref())]);
  assert.equal(other.images?.length ?? 0, 0, 'Фото первого чата попало во второй');
  assert.match(other.text, /Запись второго чата/);
  await switchChat(1);
  await thumbnail.waitFor();
  await page.evaluate(() => {
    const devices = navigator.mediaDevices, get = devices.getUserMedia.bind(devices);
    devices.getUserMedia = () => new Promise((_, reject) => {
      window.rejectOld = () => reject(Error('Старое разрешение'));
      devices.getUserMedia = async options => {
        devices.getUserMedia = get;
        const stream = await get(options);
        window.newTrack = stream.getAudioTracks()[0];
        return stream;
      };
    });
  });
  await mic.click();
  await page.waitForFunction(() => !!window.rejectOld);
  await switchChat(2);
  await mic.click();
  await page.waitForFunction(() => window.newTrack?.readyState === 'live');
  await page.evaluate(() => window.rejectOld());
  await button('Удалить запись').click();
  await page.waitForFunction(() => window.newTrack.readyState === 'ended');
  assert.deepEqual(errors, []);
  await switchChat(1);
  await thumbnail.waitFor();
  await page.waitForFunction(() => document.querySelector('#message')?.value === 'Моя подпись');
  await mic.click();
  await finish.waitFor();
  await page.waitForTimeout(1000);
  remote.send(JSON.stringify({type:'draftChanged',sessionId:1,from:'second',text:'Другой черновик'}));
  await page.waitForTimeout(100);
  await finish.click();
  await button('Повторить').waitFor();
  assert.equal(await area.inputValue(), 'Другой черновик');
  await area.fill('');
  let warning;
  page.once('dialog', async dialog => { warning = dialog.message(); await dialog.dismiss(); });
  await button('Вернуть без записи').click();
  assert.match(warning, /запись/i);
  await button('Повторить').click();
  await Promise.race([voiceSent.promise, new Promise((_, reject) => setTimeout(() => reject(Error('Нет повтора')), 5000).unref())]);
  assert.equal(attempts, 2);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].images.length, 1);
  assert.match(sent[0].text, /Моя подпись\n\nМой комментарий/);
  assert.deepEqual(errors, []);
  await page.close();
}

(async () => {
  const browser = await chromium.launch({args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream'],executablePath:process.env.CHROMIUM || '/usr/bin/chromium'});
  try {
    await check(browser, false);
    await check(browser, true);
  } finally {
    await browser.close();
  }
})();
