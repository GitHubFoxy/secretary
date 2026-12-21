// node browser-tests/session-links.cjs <временная сборка>, с внешним playwright-core
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const fs = require('node:fs');

async function check(browser, root) {
  const context = await browser.newContext({serviceWorkers:'block'});
  context.setDefaultTimeout(5000);
  const sessions = [
    {id:1, name:'Secretary', secretary:true, internal:true},
    {id:2, name:'Проект', parent_id:1},
    {id:3, name:'Проверка', parent_id:2},
  ].map(s => ({...s, harness:'codex', model:'test', status:'idle'}));
  await context.routeWebSocket('**/*', ws => {
    const send = event => ws.send(JSON.stringify(event));
    ws.onMessage(data => {
      const {type, id, requestId, hidden} = JSON.parse(data);
      if (type === 'visibility') {
        sessions.find(s => s.id === id).hidden = hidden;
        send({type:'sessions', sessions});
      }
      send({type:'reply', requestId, messages:[], queue:[], hasMore:false, text:''});
    });
    send({type:'hello'});
    send({type:'sessions', sessions});
  });

  const page = await context.newPage();
  const button = name => page.getByRole('button', {name});
  const link = name => page.getByRole('link', {name});
  await page.goto(root + '?session=2');
  await page.locator('h1', {hasText:'Проект'}).waitFor();
  await button('Список сессий').click();
  const home = link('Открыть основной чат');
  const worker = link('Проверка');
  assert.equal(await home.evaluate(a => a.href), root);
  for (const anchor of [home, link('Проект')]) {
    assert.equal(await anchor.evaluate(a => getComputedStyle(a).textDecorationLine), 'none');
  }
  assert.equal(await link('Проект').evaluate(a => a.href), root + '?session=2');
  await button('Показать Workers').click();
  await button('Скрыть сессию Проверка').click();
  await button('Скрытые').click();
  assert.equal(await worker.evaluate(a => a.href), root + '?session=3');
  await button('Вернуть сессию Проверка').click();
  await button('Скрыть сессию Проверка').waitFor();
  for (const [anchor, options, title] of [
    [worker, {modifiers:['Control']}, 'Проверка'],
    [home, {button:'middle'}, 'Secretary'],
  ]) {
    const [tab] = await Promise.all([context.waitForEvent('page'), anchor.click(options)]);
    await tab.locator('h1', {hasText:title}).waitFor();
    await tab.close();
    assert.equal(page.url(), root + '?session=2');
  }
  for (const event of ['contextmenu', 'click']) {
    assert.ok(await worker.evaluate((a, type) => {
      let allowed;
      window.addEventListener(type, event => {
        allowed = !event.defaultPrevented;
        event.preventDefault();
      }, {once:true});
      a.dispatchEvent(new MouseEvent(type, {bubbles:true, cancelable:true, metaKey:type === 'click'}));
      return allowed;
    }, event));
  }
  await worker.click();
  await page.locator('aside').waitFor({state:'hidden'});
  assert.equal(page.url(), root + '?session=3');
  await page.goBack();
  await page.locator('h1', {hasText:'Проект'}).waitFor();
  await button('Список сессий').click();
  await home.click();
  await page.locator('h1', {hasText:'Secretary'}).waitFor();
  assert.equal(page.url(), root);
}

(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM || '/usr/bin/chromium'});
  const server = http.createServer((req, res) => {
    const {pathname} = new URL(req.url, 'http://localhost');
    const file = pathname === '/' ? 'index.html' : pathname;
    const types = {'.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.json':'application/json'};
    res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
    fs.createReadStream(path.join(process.argv[2], file)).on('error', () => res.writeHead(404).end()).pipe(res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await check(browser, `http://127.0.0.1:${server.address().port}/`); }
  finally { server.close(); await browser.close(); }
})();
