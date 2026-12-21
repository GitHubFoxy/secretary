// Внешний playwright-core и Chromium. node browser-tests/experimental-check.cjs <временная сборка>
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');

async function check(browser, mobile) {
  const page = await browser.newPage({serviceWorkers:'block', viewport:mobile ? {width:390,height:844} : {width:1366,height:900}, isMobile:mobile, hasTouch:mobile});
  page.setDefaultTimeout(15000);
  const answer = 'Проверил расписание. Встречи не пересекаются.';
  const messages = [
    {kind:'user', text:'Проверь расписание на завтра'},
    {kind:'step', tool:'Read', summary:'calendar'},
    {kind:'agent', text:answer},
    {kind:'report', report:{id:2,harness:'codex'}, text:'В календаре две встречи.'},
    {kind:'skill', id:1, name:'calendar', reason:'Ежедневная проверка', content:'Проверять пересечения встреч'},
  ].map((m,i) => ({...m,cursor:i+1}));
  await page.route('**/*', route => {
    const {pathname} = new URL(route.request().url());
    if (pathname === '/' || pathname.startsWith('/assets/') || pathname === '/build-version.json')
      return route.fulfill({path:path.join(process.argv[2], pathname === '/' ? 'index.html' : pathname)});
    if (pathname === '/settings/specialist-model') return route.fulfill({json:{harness:'codex',model:'gpt-6.3-astra',reasoning:'low'}});
    return route.fulfill({json:{}});
  });
  let send;
  await page.routeWebSocket('**/ws', ws => {
    send = event => ws.send(JSON.stringify(event));
    ws.onMessage(data => {
      const c = JSON.parse(data);
      if (c.type === 'setExperimentalMode') send({type:'experimentalMode', enabled:c.enabled});
      send({type:'reply', text:'', requestId:c.requestId, messages, queue:[], hasMore:false});
    });
    send({type:'hello'});
    send({type:'sessions', sessions:[
      {id:1, secretary:true, name:'Secretary', status:'idle', harness:'codex'},
      {id:2, name:'Календарь', status:'idle', harness:'codex'},
    ]});
  });
  const shot = async state => {
    if (process.argv[3]) await page.screenshot({path:path.join(process.argv[3], (mobile?'mobile':'desktop')+'-'+state+'.png')});
  };
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://localhost:38971/');
  const thinking = page.getByText('Thinking…');
  await thinking.waitFor();
  await shot('off');
  const menu = page.getByLabel('Список сессий');
  await menu.click();
  await page.getByTitle('Настройки',{exact:true}).click();
  const box = page.getByRole('checkbox',{name:/Экспериментальный режим/});
  assert.equal(await box.isChecked(), false);
  await box.click();
  await page.locator('input:checked').and(box).waitFor();
  await shot('settings');
  await page.getByLabel('Назад',{exact:true}).click();
  send({type:'secretary_reply', text:answer});
  await page.getByText(answer).waitFor();
  assert.equal(await thinking.count(), 0);
  assert.equal(await page.getByText(answer).count(), 1);
  assert(await page.getByRole('button',{name:'Принять'}).isEnabled());
  await page.getByText('В календаре две встречи.').waitFor();
  await shot('on');
  send({type:'experimentalMode', enabled:false});
  await thinking.waitFor();
  send({type:'hello', experimentalMode:true});
  await thinking.waitFor({state:'hidden'});
  await menu.click();
  await page.getByText('Календарь',{exact:true}).last().click();
  await thinking.waitFor();
  assert.deepEqual(errors, []);
  await page.close();
}

(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM || '/usr/bin/chromium'});
  try {
    for (const mobile of [true,false]) await check(browser, mobile);
  } finally { await browser.close(); }
})();
