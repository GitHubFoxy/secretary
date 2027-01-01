// Внешний playwright-core и Chromium. node browser-tests/experimental-check.cjs <временная сборка>
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

async function check(browser, mobile, scenario) {
  const page = await browser.newPage({serviceWorkers:'block', viewport:mobile ? {width:390,height:844} : {width:1366,height:900}, isMobile:mobile, hasTouch:mobile});
  page.setDefaultTimeout(15000);
  const answer = 'Проверил расписание. Встречи не пересекаются.';
  const messages = [
    {kind:'user', text:'Проверь расписание на завтра'},
    {kind:'thinking', text:'Сверяю интервалы'},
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
  let connections = 0;
  let socket, enabled = false;
  const send = event => socket.send(JSON.stringify(event));
  function setMode(value) {
    enabled = value;
    send({type:'experimentalMode', enabled});
  }
  function sessions(status) {
    send({type:'sessions', sessions:[
      {id:1, secretary:true, name:'Secretary', status, runningSince:6, harness:'codex'},
      {id:2, name:'Календарь', status:'idle', harness:'codex'},
    ]});
  }
  await page.routeWebSocket('**/ws', ws => {
    connections++;
    socket = ws;
    ws.onMessage(data => {
      const c = JSON.parse(data);
      if (c.type === 'setExperimentalMode') setMode(c.enabled);
      send({type:'reply', text:'', requestId:c.requestId, messages, queue:[], hasMore:false});
    });
    send({type:'hello', experimentalMode:enabled});
    sessions('idle');
  });
  const shot = async state => {
    if (process.argv[3]) await page.screenshot({path:path.join(process.argv[3], (mobile?'mobile':'desktop')+'-'+state+'.png')});
  };
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://localhost:38971/');
  const press = locator => mobile ? locator.tap() : locator.click();
  const menu = page.getByRole('button', {name:'Список сессий'});
  const steps = page.getByRole('button', {name:/Ход завершён/});
  const thinking = page.getByText('Сверяю интервалы', {exact:true});
  const details = page.getByText('Read: calendar', {exact:true});
  const live = page.getByRole('button', {name:/В работе · 1/});

  async function checkChat(hidden, running = false) {
    await page.getByText(answer, {exact:true}).waitFor();
    await page.getByText('В календаре две встречи.').waitFor();
    assert(await page.getByRole('button', {name:'Принять'}).isEnabled());
    for (const item of [thinking, details, page.getByText('Проверяю перенос')]) {
      assert.equal(await item.count(), 0);
    }
    await steps.first().waitFor({state:hidden ? 'detached' : 'visible'});
    await live.waitFor({state:running && !hidden ? 'visible' : 'detached'});
    assert.deepEqual(errors, []);
  }

  async function toggle(value) {
    await press(menu);
    const profile = page.getByRole('button', {name:'Профиль', exact:true});
    const box = page.getByRole('checkbox', {name:/Мессенджер/});
    await Promise.race([
      press(profile).then(() => box.waitFor()),
      page.waitForEvent('pageerror').then(error => { throw error; }),
    ]);
    assert.equal(await box.isChecked(), !value);
    await press(box);
    await box.and(page.locator(value ? 'input:checked' : 'input:not(:checked)')).waitFor();
    assert.equal(enabled, value);
    await shot('settings');
    await press(page.getByRole('button', {name:'Назад', exact:true}));
  }

  await checkChat(false);
  if (scenario === 'скрытие открытых шагов') {
    await press(steps.first());
    await page.getByRole('listitem').filter({hasText:'Чтение файла'}).waitFor();
    setMode(true);
    await checkChat(true);
    return;
  }
  await shot('off');
  for (const running of [false, true]) {
    if (running) {
      sessions('running');
      for (const item of [{kind:'user', text:'А если перенести встречу?'}, {kind:'thinking', text:'Проверяю перенос'}, {kind:'step', tool:'Read'}]) {
        const message = {...item, cursor:messages.length + 1};
        messages.push(message);
        send({type:'message', sessionId:1, message});
      }
      await checkChat(false, true);
    }
    for (const value of [true, false, true, false]) {
      if (scenario === 'переключатель профиля') await toggle(value);
      else setMode(value);
      await checkChat(value, running);
      const label = value && running ? 'Работаю…' : 'На связи';
      await page.locator('header [role=status]').getByText(label, {exact:true}).waitFor();
    }
  }
  sessions('idle');
  await steps.nth(1).waitFor();
  setMode(true);
  send({type:'secretary_reply', text:answer});
  await live.waitFor({state:'detached'});
  await checkChat(true);
  await shot('on');
  await page.reload();
  await checkChat(true);
  assert.equal(connections, 2);
  // Пока клиент отключён, режим на Host изменился.
  await socket.close();
  enabled = false;
  await steps.nth(1).waitFor();
  assert.equal(connections, 3);
  assert.equal(await thinking.count(), 0);
  setMode(true);
  await steps.first().waitFor({state:'detached'});
  await press(menu);
  await press(page.getByRole('navigation').getByRole('button', {name:'Календарь', exact:true}));
  await page.getByRole('heading', {name:'Календарь'}).waitFor();
  await steps.nth(1).waitFor();
  assert.deepEqual(errors, []);
}

for (const mobile of [false, true]) {
  for (const scenario of ['события WebSocket', 'скрытие открытых шагов', 'переключатель профиля']) {
    test((mobile ? 'touch' : 'ПК') + ' — ' + scenario, async () => {
      const browser = await chromium.launch({executablePath:process.env.CHROMIUM || '/usr/bin/chromium'});
      try { await check(browser, mobile, scenario); }
      finally { await browser.close(); }
    });
  }
}
