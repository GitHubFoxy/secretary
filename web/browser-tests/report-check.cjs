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
  await page.getByRole('button', {name:'1 working...', exact:true}).tap();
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

(async () => {
  const browser = await chromium.launch({headless:!process.env.DISPLAY, executablePath:process.env.CHROMIUM || '/usr/bin/chromium'});
  try {
    for (const width of [390,1280]) for (const count of [1,20,43]) await checkReturn(browser, width, count);
  } finally {
    await browser.close();
  }
})();
