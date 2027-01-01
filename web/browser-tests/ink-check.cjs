// Запуск с внешним playwright-core и Chromium: node ink-check.cjs <каталог временной сборки>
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
  const uploaded = [];
  const otherSent = Promise.withResolvers();
  const drafts = new Map(), sent = [];
  const voiceSent = Promise.withResolvers();
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/voice' && new URL(page.url()).searchParams.get('session') === '2')
      return route.fulfill({json:{text:'Запись второго чата'}});
    if (url.pathname === '/voice') return route.fulfill(++attempts === 1 ? {status:503,body:'Повторите распознавание'} : {json:{text:'Мой комментарий'}});
    if (url.pathname === '/files') {
      uploaded.push({name:url.searchParams.get('name'), png:route.request().postDataBuffer().toString('base64')});
      return route.fulfill({json:{id:'photo'}});
    }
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
  const comment = button('Записать комментарий к фото');
  await page.waitForSelector('#message:not(:disabled)');
  const paste = () => area.evaluate((t, name) => {
    const data = new DataTransfer();
    const png = document.createElement('canvas').toDataURL().split(',')[1];
    data.items.add(new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], name, {type:'image/png'}));
    t.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
  }, mobile ? 'clipboard-image' : 'photo.png');
  await area.fill('Моя подпись');
  await paste();
  const thumbnail = button('Разметить изображение');
  await thumbnail.waitFor();
  assert.equal(await page.getByText('Правка', {exact:true}).count(), 0);
  const shot = name => process.argv[3] && page.screenshot({path:path.join(process.argv[3], (mobile ? 'touch-' : 'pc-') + name + '.png')});
  await shot('thumbnail');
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
  await shot('editor');
  if (!mobile) {
    await page.getByText('Обработка…').waitFor({state:'hidden'});
    await page.evaluate(() => {
      const Worker = window.Worker;
      window.Worker = class {
        postMessage() {
          window.Worker = Worker;
          window.releasePreview = () => this.onmessage({data:{type:'image/webp', data:'delayed'}});
        }
        terminate() {}
      };
    });
    await canvas.click();
    await button('Готово').click();
    await page.waitForFunction(() => !!window.releasePreview);
    await button('Закрыть').click();
    await canvas.waitFor({state:'detached'});
    await thumbnail.click();
    await canvas.waitFor();
    await canvas.click();
    await page.evaluate(() => window.releasePreview());
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert(await canvas.isVisible(), 'Запоздалая подготовка закрыла новый редактор');
    await button('Отменить штрих').click();
  }
  const pixels = () => canvas.evaluate(c => c.toDataURL());
  const original = await pixels();
  const text = page.getByRole('textbox', {name:'Надпись'});
  await button('Текст')[mobile ? 'tap' : 'click']();
  await text.fill('Горы\nна закате');
  if (mobile) {
    const viewport = page.viewportSize();
    await page.setViewportSize({width:360, height:312});
    await button('Завершить ввод').waitFor();
    await page.waitForFunction(() => document.querySelector('dialog canvas').clientHeight > 150);
    await button('Завершить ввод').tap();
    await button('Добавить надпись').waitFor();
    await page.setViewportSize(viewport);
  }
  const first = await pixels();
  assert.notEqual(first, original);
  await button('Добавить надпись').click();
  await text.fill('Вторая');
  await page.getByLabel('Стиль', {exact:true}).selectOption('background');
  await page.getByLabel('Шрифт', {exact:true}).selectOption('monospace');
  await button('Жёлтый').click();
  const second = await pixels();
  assert.notEqual(second, first);
  await button('Удалить надпись').click();
  assert.equal(await pixels(), first);
  await button('Отменить действие').click();
  assert.equal(await pixels(), second);
  assert.equal(await text.inputValue(), 'Вторая');
  await text.fill('');
  assert.equal(await pixels(), first);
  await button('Сброс').click();
  assert.equal(await pixels(), original);
  const box = await canvas.boundingBox();
  const x = box.x + box.width/2, y = box.y + box.height/2;
  if (mobile) {
    const touch = await page.context().newCDPSession(page);
    await touch.send('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[{x:x-30,y}]});
    await touch.send('Input.dispatchTouchEvent', {type:'touchMove',touchPoints:[{x:x+30,y}]});
    await touch.send('Input.dispatchTouchEvent', {type:'touchCancel',touchPoints:[]});
    await touch.detach();
  } else {
    await page.mouse.move(x-30,y);
    await page.mouse.down();
    await page.mouse.move(x+30,y);
    await page.mouse.up();
  }
  const done = button('Готово');
  if (mobile) {
    await page.evaluate(() => {
      const original = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = callback => {
        HTMLCanvasElement.prototype.toBlob = original;
        window.latePng = () => callback(new Blob(['stale']));
      };
    });
    await done.tap();
    await page.getByText('Сохраняю…').waitFor();
    await page.locator('dialog').getByText(/Не удалось сохранить/).waitFor({timeout:20000});
    await page.evaluate(() => window.latePng());
  }
  await page.evaluate(() => {
    const original = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function () {
      HTMLCanvasElement.prototype.toBlob = original;
      throw new Error('PNG export failed');
    };
  });
  await done.click();
  await page.locator('dialog').getByText(/Не удалось сохранить/).waitFor();
  assert(await button('Отменить штрих').isEnabled());
  await page.evaluate(() => {
    const Worker = window.Worker;
    window.Worker = class {
      constructor() {
        window.Worker = Worker;
        throw new Error('preview unavailable');
      }
    };
  });
  await done.click();
  await page.locator('dialog').getByText(/Не удалось сохранить/).waitFor();
  await done[mobile ? 'tap' : 'click']();
  await canvas.waitFor({state:'detached'});
  assert.equal(await area.inputValue(), 'Моя подпись');
  const red = await button('Разметить изображение').locator('img').evaluate(async image => {
    await image.decode();
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.drawImage(image, 0, 0);
    return ctx.getImageData(150,75,1,1).data[0];
  });
  assert(red > 220);
  await thumbnail.click({position:{x:10,y:74}});
  await canvas.waitFor();
  assert.equal(await button('Перо').getAttribute('aria-pressed'), 'true');
  await button('Закрыть').click();
  await canvas.waitFor({state:'detached'});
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
  await button('Остановить запись').waitFor();
  await page.waitForTimeout(1000);
  await button('Остановить запись').click();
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
  await comment.click();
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
  await comment.click();
  const finishComment = button('Завершить запись');
  await finishComment.waitFor();
  await page.waitForTimeout(1000);
  await finishComment.click();
  await button('Отправить фото с комментарием').click();
  remote.send(JSON.stringify({type:'draftChanged',sessionId:1,from:'second',text:'Другой черновик'}));
  await button('Повторить').waitFor();
  assert.equal(await area.inputValue(), 'Другой черновик');
  assert(await button('Отменить').isVisible());
  await button('Повторить').click();
  await Promise.race([voiceSent.promise, new Promise((_, reject) => setTimeout(() => reject(Error('Нет повтора')), 5000).unref())]);
  assert.equal(attempts, 2);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].images.length, 1);
  assert.equal(uploaded.length, 1);
  assert.equal(uploaded[0].name, mobile ? 'clipboard-image.png' : 'photo.png');
  for (const data of [uploaded[0].png, sent[0].images[0].data]) {
    const pixel = await page.evaluate(async data => {
      const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes]));
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      return Array.from(ctx.getImageData(150,75,1,1).data);
    }, data);
    assert(pixel[0] > pixel[1] + 60 && pixel[3] > 0, String(pixel));
  }
  assert.match(sent[0].text, /Моя подпись\n\nМой комментарий/);
  await paste();
  await page.getByRole('button', {name:/Удалить вложение/}).click();
  assert.equal(await thumbnail.count(), 0);
  assert.equal(await canvas.count(), 0);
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
