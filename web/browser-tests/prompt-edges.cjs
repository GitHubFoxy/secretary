// Run in an isolated Chromium profile with a test WebSocket. The clipboard is local to headless Chromium.
const {chromium} = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');

async function check(browser,width) {
  const page = await browser.newPage({viewport:{width,height:800}, hasTouch:width<600,
    isMobile:width<600, permissions:['clipboard-read','clipboard-write'], serviceWorkers:'block'});
  page.setDefaultTimeout(5000);
  const sent = [], delivered = Promise.withResolvers();
  await page.route('**/*', route => {
    const {pathname} = new URL(route.request().url());
    if (pathname !== '/' && !pathname.startsWith('/assets/') && pathname !== '/build-version.json')
      return route.fulfill({json:{}});
    return route.fulfill({path:path.join(process.argv[2], pathname === '/' ? 'index.html' : pathname)});
  });
  const step = {kind:'step',cursor:1,tool:'Read',calls:[{id:'0000000000000001',tool:'Read'}]};
  await page.routeWebSocket('**/ws', ws => {
    ws.onMessage(data => {
      const c = JSON.parse(data);
      if (c.type === 'send') { sent.push(c.text); delivered.resolve(); }
      ws.send(JSON.stringify({type:'reply',requestId:c.requestId,text:'',messages:[step],queue:[],hasMore:false}));
    });
    ws.send(JSON.stringify({type:'hello'}));
    ws.send(JSON.stringify({type:'sessions',sessions:[{id:1,secretary:true,folder:'/tmp',status:'idle',harness:'codex'}]}));
  });
  await page.goto('http://localhost/');
  const area = page.locator('#message:not(:disabled)');
  const height = () => area.evaluate(el=>el.offsetHeight);
  const empty = await height();
  const shot = async name => {
    if (process.env.PROMPT_SHOTS) await page.screenshot({path:path.join(process.env.PROMPT_SHOTS,width+'-'+name+'.png')});
  };
  const header = page.getByRole('button',{name:/Ход завершён/}).first();
  async function inspect(name, selector) {
    await header.waitFor();
    const content = header.locator('..').locator(selector);
    for (const expanded of [false,true]) {
      assert.equal(await header.getAttribute('aria-expanded'),String(expanded));
      assert.doesNotMatch(await header.textContent(),/[▸▾]/);
      assert.equal(await content.isVisible(), expanded);
      if (expanded) assert.ok((await content.innerText()).trim());
      await shot(name + (expanded ? 'expanded' : 'collapsed'));
      await header.click();
    }
    assert.equal(await header.getAttribute('aria-expanded'),'false');
    assert.equal(await content.isVisible(),false);
  }
  await inspect('', 'ol[aria-label="Шаги"] li');
  const paste = async text => {
    await page.evaluate(value=>navigator.clipboard.writeText(value),text);
    await area.press('Control+v');
  };
  await area.fill(' \n\t'.repeat(10));
  await area.evaluate(t=>t.form.requestSubmit());
  assert.equal(await height(),empty);
  const mic = page.getByRole('button',{name:'Голосовое сообщение',exact:true});
  await mic.waitFor();
  await page.getByRole('button',{name:'Прикрепить',exact:true}).waitFor();
  const field = await area.boundingBox();
  const record = await mic.boundingBox();
  assert.ok(record.x - field.x - field.width <= 12, 'Пустое поле должно доходить до микрофона');
  await shot('blank');
  const code = 'Проверь код\n\n    if ok:\n        run()\n\nКонец';
  await paste('  \n'+code+'\n  ');
  assert.equal(await area.inputValue(),code);
  await area.selectText();
  await paste('  '+code+'  ');
  assert.equal(await area.inputValue(),code);
  await area.evaluate(t=>t.setSelectionRange(7,7));
  await paste('  этот  ');
  const edited = code.replace('Проверь','Проверь  этот  ');
  assert.equal(await area.inputValue(),edited);
  await shot('code');
  await area.fill(' \n'+edited+'\n\t');
  if (width<600) await page.getByRole('button',{name:'Отправить', exact:true}).tap();
  else await area.press('Enter');
  await delivered.promise;
  assert.deepEqual(sent,[edited]);
  await page.close();
  console.log(width,'OK');
}
(async()=>{
  const browser = await chromium.launch({executablePath:'/usr/bin/chromium'});
  try { for (const width of [360,1280]) await check(browser,width); }
  finally { await browser.close(); }
})();
