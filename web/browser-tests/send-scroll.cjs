// node send-scroll.cjs <временная сборка> <CDP изолированного браузера>
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');

async function check(page, clean, width) {
  page.setDefaultTimeout(8000);
  const status = status => socket.send(JSON.stringify({type:'sessions', sessions:[
    {id:1, secretary:true, name:'Secretary', status, harness:'codex'}
  ]}));
  let releaseOlder;
  const older = new Promise(resolve => releaseOlder = resolve);
  let requested;
  const requestOlder = new Promise(resolve => requested = resolve);
  const history = Array.from({length:40}, (_, i) => ({kind:'agent', cleanVisible:true, cursor:i+11, text:'История ' + i}));
  let socket, sent;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/' && !url.pathname.startsWith('/assets/')) return route.fulfill({json:{}});
    return route.fulfill({path:path.join(process.argv[2], url.pathname === '/' ? 'index.html' : url.pathname)});
  });
  await page.routeWebSocket('**/ws', ws => {
    socket = ws;
    ws.onMessage(async data => {
      const c = JSON.parse(data);
      if (c.type === 'send') sent = c;
      if (c.type === 'read' && c.before) {
        requested();
        await older;
        const messages = Array.from({length:10}, (_,i)=>({kind:'agent',cleanVisible:true,cursor:i+1,text:'Старое '+i}));
        ws.send(JSON.stringify({type:'reply',requestId:c.requestId,messages,queue:[],hasMore:false}));
        return;
      }
      ws.send(JSON.stringify({type:'reply', requestId:c.requestId, messages:history, queue:[], text:'', hasMore:true}));
    });
    ws.send(JSON.stringify({type:'hello', optimisticMessages:1, agentPreview:1, experimentalMode:clean}));
    ws.send(JSON.stringify({type:'sessions', sessions:[{id:1, secretary:true, name:'Secretary', status:'idle', harness:'codex'}]}));
  });
  let cursor = history.at(-1).cursor;
  const append = message => socket.send(JSON.stringify({type:'message', sessionId:1, message:{cleanVisible:true, ...message, cursor:++cursor}}));
  await page.goto('http://localhost/');
  const list = page.locator('[aria-live="polite"].overflow-y-auto');
  const send = async text => {
    await page.locator('#message:not(:disabled)').fill(text);
    await page.locator('[aria-label="Отправить"]').click();
    await list.locator('[data-message]').filter({hasText:text}).first().waitFor();
  };
  const gap = text => list.evaluate((s, text) => {
    const row = [...s.querySelectorAll('[data-message]')].find(el => el.textContent.includes(text));
    return row.getBoundingClientRect().top - s.getBoundingClientRect().top;
  }, text);
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.emulateMedia({reducedMotion:'reduce'});
  const ack = images => {
    status('running');
    append({kind:'user', text:sent.text, clientMessageId:sent.clientMessageId, images});
  };
  const finish = async text => {
    append({kind:'agent', text});
    status('idle');
    await settle();
  };
  const shot = stage => process.env.SHOTS && page.screenshot({
    path:path.join(process.env.SHOTS, [width, clean ? 'messenger' : 'regular', stage].join('-')+'.png')
  });
  const inContext = async text => {
    await settle();
    const y = await gap(text);
    assert.ok(y > 100 && y < await list.evaluate(s => s.clientHeight), text+' y='+y);
    assert.ok(await list.evaluate(s => parseFloat(s.firstElementChild.style.marginBottom) < s.clientHeight / 2));
  };
  const ok = list.getByText('Ок', {exact:true});
  await send('Первый вопрос');
  await inContext('Первый вопрос');
  assert.equal(await ok.count(),0);
  ack();
  socket.send(JSON.stringify({type:'agent_preview', sessionId:1, text:'Первые слова'}));
  if (!clean) await page.getByText('Первые слова').waitFor();
  await inContext('Первый вопрос');
  assert.equal(await ok.count(),0);
  await shot('stream');
  append({kind:'agent', text:'Начало ответа'});
  await page.getByText('Начало ответа').waitFor();
  await inContext('Первый вопрос');
  status('idle');
  await settle();
  assert.ok(Math.abs(await gap('Первый вопрос') - 12) <= 1);
  await shot('short');
  await page.setViewportSize({width, height:480});
  await list.locator('[data-message]').first().evaluate(row => row.style.height = '300px');
  await settle();
  assert.ok(Math.abs(await gap('Первый вопрос') - 12) <= 1);
  assert.ok(await gap('Начало ответа') < await list.evaluate(s => s.clientHeight - 100));
  await page.setViewportSize({width, height:800});
  await settle();

  const before = await list.evaluate(s => {
    s.dispatchEvent(new WheelEvent('wheel', {deltaY:-100}));
    return s.scrollTop -= 100;
  });
  await settle();
  await send('После короткого ответа');
  await settle();
  assert.ok(Math.abs(await list.evaluate(s => s.scrollTop) - before) <= 1);
  ack();
  await finish('Уточнение');
  assert.ok(Math.abs(await list.evaluate(s => s.scrollTop) - before) <= 1);
  await list.evaluate(s => s.scrollTop = s.scrollHeight);
  await settle();

  let release;
  const delayed = new Promise(resolve => release = resolve);
  await page.route('**/late.svg', async route => {
    await delayed;
    await route.fulfill({contentType:'image/svg+xml', body:'<svg xmlns="http://www.w3.org/2000/svg" width="300" height="180"><rect width="300" height="180" fill="teal"/></svg>'});
  });
  await send('Подпись фото');
  ack([{url:'/late.svg',type:'image/png',name:'test.png'}]);
  await inContext('Подпись фото');
  assert.equal(await ok.count(),0);
  await finish('Продолжение '.repeat(400));
  await page.getByText(/Продолжение/).waitFor();
  assert.ok(Math.abs(await gap('Подпись фото') - 12) <= 1);
  release();
  await page.waitForFunction(() => document.querySelector('img[src*="late.svg"]')?.naturalWidth > 0);
  await settle();
  assert.ok(Math.abs(await gap('Подпись фото') - 12) <= 1);
  await shot('photo');
  await list.evaluate(s => { s.scrollTop = s.scrollHeight; });
  await settle();
  await send('Остановка');
  ack();
  status('interrupted');
  await settle();
  await finish('Поздний ответ');
  await inContext('Остановка');
  await send('Ручная прокрутка');
  ack();
  await settle();
  const manual = await list.evaluate(s => {
    s.dispatchEvent(new WheelEvent('wheel', {deltaY:-300}));
    return s.scrollTop -= 300;
  });
  await settle();
  await finish('После прокрутки');
  assert.ok(Math.abs(await list.evaluate(s => s.scrollTop) - manual) < 1);
  await send('Из истории');
  ack();
  await finish('Ответ на уточнение');
  await page.waitForTimeout(500);
  assert.ok(Math.abs(await list.evaluate(s => s.scrollTop) - manual) < 1);
  if (clean) {
    status('running');
    append({kind:'user',text:'[Голосовое 0:05] Голосовая проверка',clientMessageId:'test-voice'});
    await list.getByText('Голосовая проверка',{exact:false}).waitFor();
    await settle();
    assert.equal(await ok.count(),0);
    await finish('Ок');
    await ok.waitFor();
    assert.equal(await ok.count(),1);
    return;
  }
  const bottom = async () => {
    await list.evaluate(s => s.scrollTop = s.scrollHeight);
    await settle();
  };
  await bottom();

  const visit = async section => {
    await page.getByRole('button', {name:'Список сессий'}).click();
    await section.click();
    await page.getByRole('button', {name:'Назад', exact:true}).click();
    await list.waitFor();
    await settle();
  };
  const profile = page.locator('button[title="Настройки"]');
  const apps = page.getByText('Приложения', {exact:true});
  for (const section of [profile, apps]) {
    await send('Перед переходом ' + (section === profile ? 'в профиль' : 'в приложения'));
    append({kind:'user',text:sent.text,clientMessageId:sent.clientMessageId});
    append({kind:'agent',text:'Длинный ответ '.repeat(400)});
    await settle();
    await list.evaluate(s => {
      s.dispatchEvent(new WheelEvent('wheel', {deltaY:500, bubbles:true}));
      s.scrollTop = s.scrollHeight;
    });
    await settle();
    await visit(section);
    assert.ok(await list.evaluate(s => s.scrollTop > 0 && s.scrollHeight - s.clientHeight - s.scrollTop <= 1));
  }
  await list.evaluate(s => {
    s.dispatchEvent(new WheelEvent('wheel', {deltaY:-300, bubbles:true}));
    s.scrollTop -= 300;
  });
  await settle();
  const reading = await list.evaluate(s => s.scrollTop);
  await visit(profile);
  assert.ok(Math.abs(await list.evaluate(s => s.scrollTop) - reading) <= 1);

  await list.evaluate(s => {
    s.dispatchEvent(new WheelEvent('wheel', {deltaY:-500, bubbles:true}));
    s.scrollTop = 100;
  });
  await requestOlder;
  const first = page.getByText('История 3', {exact:true});
  const y = (await first.boundingBox()).y;
  await visit(page.getByText('Загрузки', {exact:true}));
  releaseOlder();
  await page.getByText('Старое 0', {exact:true}).waitFor();
  await settle();
  assert.ok(Math.abs((await first.boundingBox()).y - y) <= 1);

  await bottom();
  await send('Второй вопрос');
  ack();
  await settle();
  await page.emulateMedia({reducedMotion:'no-preference'});
  await list.evaluate(s => {
    s.addEventListener('scroll', () => {
      s.dispatchEvent(new WheelEvent('wheel', {deltaY:-100, bubbles:true}));
      s.scrollTop -= 100;
      s.dataset.stopped = s.scrollTop;
    }, {once:true});
  });
  await finish('Второй ответ');
  await page.waitForSelector('[data-stopped]');
  const stopped = Number(await list.getAttribute('data-stopped'));
  assert.ok(await gap('Второй вопрос') > 113);
  append({kind:'agent', text:'Новый фрагмент'});
  await page.getByText('Новый фрагмент').waitFor();
  await page.waitForTimeout(500);
  assert.equal(await list.evaluate(s => s.scrollTop), stopped);

  await bottom();
  await send('Третий вопрос');
  ack();
  await finish('Третий ответ');
  await page.waitForFunction(() => {
    const row = [...document.querySelectorAll('[data-message]')].find(el => el.textContent.includes('Третий вопрос'));
    const list = row.closest('[aria-live="polite"]');
    return Math.abs(row.getBoundingClientRect().top - list.getBoundingClientRect().top - 12) <= 1;
  });
}

(async () => {
  const browser = process.argv[3] ? await chromium.connectOverCDP(process.argv[3])
    : await chromium.launch({chromiumSandbox:true, executablePath:process.env.CHROMIUM});
  try {
    for (const width of [360,1280]) for (const clean of [true,false]) {
      console.log({width,clean});
      const context = await browser.newContext({serviceWorkers:'block', viewport:{width,height:800}});
      try { await check(await context.newPage(), clean, width); }
      finally { await context.close(); }
    }
    console.log('PASS send scroll');
  } finally { await browser.close(); }
})();
