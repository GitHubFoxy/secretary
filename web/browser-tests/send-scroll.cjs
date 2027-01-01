// node send-scroll.cjs <временная сборка> <CDP изолированного браузера>
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');

async function check(page) {
  const history = Array.from({length:24}, (_, i) => ({kind:'agent', cursor:i+1, text:'История ' + i}));
  let socket, sent;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/' && !url.pathname.startsWith('/assets/')) return route.fulfill({json:{}});
    return route.fulfill({path:path.join(process.argv[2], url.pathname === '/' ? 'index.html' : url.pathname)});
  });
  await page.routeWebSocket('**/ws', ws => {
    socket = ws;
    ws.onMessage(data => {
      const c = JSON.parse(data);
      if (c.type === 'send') sent = c;
      ws.send(JSON.stringify({type:'reply', requestId:c.requestId, messages:history, queue:[], text:'', hasMore:false}));
    });
    ws.send(JSON.stringify({type:'hello', optimisticMessages:1}));
    ws.send(JSON.stringify({type:'sessions', sessions:[{id:1, secretary:true, name:'Secretary', status:'idle', harness:'codex'}]}));
  });
  let cursor = history.length;
  const append = message => socket.send(JSON.stringify({type:'message', sessionId:1, message:{...message, cursor:++cursor}}));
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
  await send('Первый вопрос');
  assert.ok(Math.abs(await gap('Первый вопрос') - 12) <= 1);
  append({kind:'user', text:sent.text, clientMessageId:sent.clientMessageId});
  append({kind:'agent', text:'Начало ответа'});
  await page.getByText('Начало ответа').waitFor();
  await page.setViewportSize({width:390, height:480});
  await list.locator('[data-message]').first().evaluate(row => row.style.height = '300px');
  await settle();
  assert.ok(Math.abs(await gap('Первый вопрос') - 12) <= 1);
  assert.ok(await gap('Начало ответа') < await list.evaluate(s => s.clientHeight - 100));
  append({kind:'agent', text:'Продолжение '.repeat(400)});
  await page.getByText(/Продолжение/).waitFor();
  await settle();
  assert.ok(Math.abs(await gap('Первый вопрос') - 12) <= 1);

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

  await page.emulateMedia({reducedMotion:'no-preference'});
  await list.evaluate(s => {
    s.addEventListener('scroll', () => {
      s.dispatchEvent(new WheelEvent('wheel', {deltaY:-100, bubbles:true}));
      s.scrollTop -= 100;
      s.dataset.stopped = s.scrollTop;
    }, {once:true});
  });
  await send('Второй вопрос');
  await page.waitForSelector('[data-stopped]');
  const stopped = Number(await list.getAttribute('data-stopped'));
  assert.ok(await gap('Второй вопрос') > 113);
  append({kind:'agent', text:'Новый фрагмент'});
  await page.getByText('Новый фрагмент').waitFor();
  await page.waitForTimeout(500);
  assert.equal(await list.evaluate(s => s.scrollTop), stopped);

  await send('Третий вопрос');
  await page.waitForFunction(() => {
    const row = [...document.querySelectorAll('[data-message]')].find(el => el.textContent.includes('Третий вопрос'));
    const list = row.closest('[aria-live="polite"]');
    return Math.abs(row.getBoundingClientRect().top - list.getBoundingClientRect().top - 12) <= 1;
  });
}

(async () => {
  const browser = await chromium.connectOverCDP(process.argv[3]);
  const context = await browser.newContext({serviceWorkers:'block', viewport:{width:390,height:844}});
  try {
    await check(await context.newPage());
    console.log('PASS send scroll');
  } finally {
    await context.close();
    await browser.close();
  }
})();
