// Внешний playwright-core и Chromium. node browser-tests/report-check.cjs <временная сборка>
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');

async function openChat(page, messages, sessions = [], beforeRead) {
  await page.route('**/*', route => {
    const {pathname} = new URL(route.request().url());
    if (pathname === '/' || pathname.startsWith('/assets/') || pathname === '/build-version.json')
      return route.fulfill({path:path.join(process.argv[2], pathname === '/' ? 'index.html' : pathname)});
    return route.fulfill({json:{}});
  });
  await page.routeWebSocket('**/ws', ws => {
    ws.onMessage(async data => {
      const c = JSON.parse(data);
      if (c.type === 'read' && beforeRead) await beforeRead(c.id);
      const available = messages.filter(m => !c.before || m.cursor < c.before);
      ws.send(JSON.stringify({type:'reply', requestId:c.requestId, text:'', messages:available.slice(-20), queue:[], hasMore:available.length > 20}));
    });
    ws.send(JSON.stringify({type:'hello'}));
    ws.send(JSON.stringify({type:'sessions', sessions:[{id:1, secretary:true, name:'Test', status:'idle', harness:'codex'}, ...sessions]}));
  });
  await page.goto('http://localhost/');
}

async function checkReturn(browser, width, count) {
  const page = await browser.newPage({viewport:{width,height:760},hasTouch:true});
  page.setDefaultTimeout(5000);
  const messages = Array.from({length:40}, (_,i) => ({kind:'user',text:'Строка '+i,cursor:i+1,images:[]}));
  const m = messages[3];
  Object.assign(m, {
    kind:'report',report:{id:2,harness:'codex'},text:m.text+'\n\n'+'Текст отчёта. '.repeat(60),
  });
  let pending;
  await openChat(page, messages, [{id:2,name:'Тест',status:'running',harness:'codex',parent_id:1}],
    id => id === 1 ? pending : undefined);
  const report = page.locator('[data-message="1:4"]');
  const toggle = report.locator('button[aria-expanded]');
  await report.getByText('Текст отчёта.', {exact:false}).first().tap();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  const row = page.locator('[data-message="1:18"]');
  await row.evaluate(e => e.closest('[aria-live=polite]').scrollTop = e.offsetTop - 300);
  const position = () => row.evaluate(async e => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return Math.round(e.getBoundingClientRect().top);
  });
  const before = await position();
  let release;
  pending = new Promise(resolve => release = resolve);
  await page.getByRole('button', {name:'1 агент', exact:true}).tap();
  await page.locator('dialog[open] li button').tap();
  await page.waitForURL(/session=2/);
  await page.goBack();
  assert.equal(await position(), before);
  for (let i = 0; i < count; i++) {
    messages.push({kind:'user',text:'Новая строка ' + i,cursor:messages.length + 1,images:[]});
  }
  release();
  await page.getByText(messages.at(-1).text).waitFor({state:'attached'});
  assert.equal(await page.locator('[data-message]').count(), messages.length);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await position(), before);
  await page.close();
}

async function checkPreview(browser, width) {
  const touch = width < 600;
  const page = await browser.newPage({viewport:{width,height:844},hasTouch:touch,isMobile:touch});
  page.setDefaultTimeout(4000);
  const act = locator => touch ? locator.tap() : locator.click();
  const shot = state => process.argv[3] && page.screenshot({path:path.join(process.argv[3], width+'-single-'+state+'.png')});
  const messages = ['**Готово.** [Скачать план](https://example.org/plan)',
    '**Проверка завершена.**\n\n- Сборка прошла\n- Макеты обновлены\n- Данные сохранены\n- Ссылки проверены\n- Документация готова\n\n[Полный отчёт](https://example.org/details)',
    '**Результаты** [Сводка](https://example.org/summary) — ' + 'Проверили длинную строку с переносами. '.repeat(18)]
    .map((text,i) => ({kind:'report',cursor:i+1,text,report:{id:i+2,harness:'codex'}}));
  await openChat(page, messages, ['План','Дизайн','Аналитика'].map((name,i)=>({name,id:i+2,status:'idle',harness:'codex'})));
  const compact = page.locator('.compact .md');
  await compact.last().waitFor();
  assert.deepEqual(await compact.evaluateAll(nodes => nodes.map(n=>Math.round(n.clientHeight/parseFloat(getComputedStyle(n).lineHeight)))),[1,5,5]);
  await shot('preview');
  await act(page.getByText('Проверка завершена.',{exact:true}));
  const link = page.getByRole('link',{name:'Полный отчёт'});
  await link.waitFor();
  assert.equal(await link.getAttribute('href'),'https://example.org/details');
  assert.equal(await compact.count(),2);
  await shot('expanded');
  await link.evaluate(el=>el.addEventListener('click',e=>e.preventDefault()));
  await act(link);
  assert.equal(await compact.count(),2);
  await page.close();
}

(async () => {
  const browser = await chromium.launch({headless:!process.env.DISPLAY, executablePath:process.env.CHROMIUM || '/usr/bin/chromium'});
  try {
    for (const width of [390,1280]) {
      await checkPreview(browser, width);
    }
    for (const width of [390,1280]) for (const count of [1,20,43]) await checkReturn(browser, width, count);
  } finally {
    await browser.close();
  }
})();
