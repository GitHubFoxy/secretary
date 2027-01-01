// Из web с playwright-core >= 1.48: node browser-tests/nodes-164.js /путь/к/сборке
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';

const dist = process.argv[2];
const laptop = {id:'n1', name:'Laptop', home:'/home/dev', harnesses:['codex'], online:false, platform:'linux'};

async function mockHost(page, extra = [], machine = laptop, messages = []) {
  const commands = [];
  const sessions = [{id:1, secretary:true, internal:true, harness:'claude', folder:'/host', model:'opus', node_id:null, status:'idle'}, ...extra];
  let emit, nextSchedules;
  await page.route('**/*', route => {
    const {pathname} = new URL(route.request().url());
    if (pathname === '/' || pathname.startsWith('/assets/')) {
      return route.fulfill({path:join(dist, pathname === '/' ? 'index.html' : pathname)});
    }
    const json = pathname === '/harnesses' ? {harnesses:['claude']} :
      pathname === '/model-details' ? [{id:'test', supportedReasoningEfforts:[]}] : {};
    return route.fulfill({json});
  });
  await page.routeWebSocket('**/*', ws => {
    emit = event => ws.send(JSON.stringify(event));
    ws.onMessage(data => {
      const cmd = JSON.parse(data);
      commands.push(cmd);
      const reply = {type:'reply', requestId:cmd.requestId};
      if (cmd.type === 'schedules') {
        reply.timeZone = 'UTC';
        reply.schedules = sessions.map(({id}) => ({id, session_id:id, text:'Задача ' + id, cron:null}));
      }
      if (cmd.type === 'schedules' && nextSchedules) {
        nextSchedules(() => emit(reply));
        nextSchedules = undefined;
        return;
      }
      if (cmd.type === 'draft') reply.text = '';
      if (cmd.type === 'read') Object.assign(reply, {messages, queue:[]});
      if (cmd.type === 'create') {
        reply.id = 2;
        sessions.push({id:2, name:'Remote', folder:cmd.folder, node_id:cmd.nodeId, harness:cmd.harness, model:cmd.model, status:'idle'});
        emit({type:'sessions', sessions});
      }
      emit(reply);
      if (cmd.type === 'send') emit({type:'queue', sessionId:cmd.id, items:[{id:7, clientMessageId:cmd.clientMessageId, text:cmd.text, images:[]}]});
      if (cmd.type === 'cancelQueued') emit({type:'queue', sessionId:cmd.id, items:[]});
    });
    emit({type:'sessions', sessions});
    emit({type:'hello', messageReceipts:1, optimisticMessages:1});
    emit({type:'nodes', nodes:[machine]});
  });
  return {commands, holdSchedules() { return new Promise(resolve => { nextSchedules = resolve; }); }, idle() { emit({type:'sessions', sessions}); }, running(id, count = 1) {
    const workers = Array.from({length:count-1}, (_,i) => ({id:10+i, parent_id:id, name:'Worker '+i, harness:'codex', status:'running'}));
    emit({type:'sessions',sessions:[...sessions.map(s=>s.id===id?{...s,status:'running'}:s), ...workers]});
  }, offline() { emit({type:'nodes', nodes:[{...machine, online:false}]}); }, revoke() {
    emit({type:'nodes', nodes:[], revoked:[{id:laptop.id, name:laptop.name}]});
  }};
}

for (const mobile of [false, true]) for (const platform of ['linux','win32']) {
  const machine = platform === 'win32' ? {...laptop, platform, home:'D:\\Users\\Demo'} : laptop;
  const project = platform === 'win32' ? 'D:\\Users\\Demo\\My Project' : '/home/dev/project';
  test(`#164 Chromium ${platform} ${mobile ? 'mobile' : 'desktop'}`, async t => {
    const browser = await chromium.launch({executablePath:process.env.CHROME || '/usr/bin/chromium', args:['--disable-background-networking']});
    t.after(() => browser.close());
    const page = await browser.newPage({
      serviceWorkers:'block', isMobile:mobile, hasTouch:mobile,
      viewport:mobile ? {width:390, height:844} : {width:1440, height:900},
    });
    page.setDefaultTimeout(4000);
    const activate = locator => mobile ? locator.tap() : locator.click();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const host = await mockHost(page, [], machine);
    const button = name => page.getByRole('button', {name, exact:true});
    await page.goto('https://host.test/');
    await activate(button('Список сессий'));
    await activate(button('Подключить машину'));
    await page.getByRole('heading', {name:'Устройства и подключения'}).waitFor();
    await activate(button('Создать тред на Laptop'));

    const picker = page.getByRole('combobox', {name:'Машина'});
    const folder = page.getByLabel(/Папка на машине/);
    assert.equal(await picker.inputValue(), laptop.id);
    assert.equal(await folder.inputValue(), '');
    assert(await button('Создать тред').isDisabled());
    await folder.fill(platform === 'win32' ? '/home/dev' : 'D:\\Users\\Demo');
    assert(await button('Создать тред').isDisabled());
    await folder.fill(project);
    await picker.selectOption('');
    assert.equal(await folder.inputValue(), '');
    assert(await button('Создать тред').isDisabled());
    if (platform === 'win32') {
      await page.route('**/model-details?harness=codex', route =>
        route.fulfill({status:503, body:'PRIVATE-CATALOG-ERROR'}), {times:1});
    }
    await picker.selectOption(laptop.id);
    if (platform === 'win32') {
      await page.getByPlaceholder('ID модели').fill('custom-local');
      assert.doesNotMatch(await page.locator('body').innerText(), /PRIVATE-CATALOG-ERROR/);
      await activate(button('Повторить загрузку списка моделей'));
      const catalog = page.locator('select#picker-model option[value="test"]');
      await catalog.waitFor({state:'attached'});
      assert.equal(await page.locator('#picker-model').inputValue(), 'custom-local');
      await page.getByText(/нет в каталоге Host/).waitFor();
      await picker.selectOption('');
      await picker.selectOption(laptop.id);
      await catalog.waitFor({state:'attached'});
      assert.equal(await page.locator('#picker-model').inputValue(), 'custom-local');
    }
    assert.equal(await folder.inputValue(), project);
    await activate(button('Создать тред'));

    await page.getByText(/Laptop.*не в сети/i).first().waitFor();
    const create = host.commands.find(c => c.type === 'create');
    assert.equal(create.nodeId, laptop.id);
    if (platform === 'win32') assert.equal(create.model,'custom-local');
    assert.equal(create.folder, project);
    const input = page.locator('textarea');
    await input.fill('offline test');
    await activate(button('Отправить'));
    const cancel = button('Отменить');
    await cancel.waitFor();
    assert.match(await page.locator('body').innerText(), /очеред/i);
    const autoStart = page.getByText(/Задания запустятся автоматически, когда /);
    await activate(button('Машина и папка'));
    await autoStart.waitFor();
    await activate(page.getByRole('dialog').getByRole('button', {name:'Закрыть'}));
    await page.getByRole('dialog').waitFor({state:'hidden'});
    await activate(cancel);
    await cancel.waitFor({state:'hidden'});
    const {id, messageId} = host.commands.find(c => c.type === 'cancelQueued');
    assert.deepEqual({id, messageId}, {id:2, messageId:7});

    await input.fill('revoked test');
    host.revoke();
    await page.getByText('Laptop · Доступ отозван', {exact:true}).waitFor();
    assert.equal(await page.getByText(/Laptop.*не в сети/i).count(), 0);
    assert(!await autoStart.isVisible());
    const send = button('Отправить');
    assert(!await send.isVisible() || await send.isDisabled());
    if (await input.isVisible()) await input.press('Enter');
    await activate(button('Создать новый тред'));
    await folder.waitFor();
    assert.equal(await folder.inputValue(), '');
    assert(await button('Создать тред').isDisabled());
    assert.equal(await picker.locator('option[value="n1"]:enabled').count(), 0);
    assert.deepEqual(host.commands.filter(c => c.type === 'send').map(c => [c.id, c.text]), [[2, 'offline test']]);
    assert.deepEqual(errors, []);
  });
}

test('Машина и конец пути делят одну строку рядом с кнопками', async t => {
  const browser = await chromium.launch({executablePath:process.env.CHROME || '/usr/bin/chromium'});
  t.after(() => browser.close());
  for (const width of [320, 390, 1280]) {
    const mobile = width < 600;
    const page = await browser.newPage({viewport:{width,height:844}, isMobile:mobile, hasTouch:mobile, serviceWorkers:'block'});
    const activate = button => mobile ? button.tap() : button.click();
    const local = {id:2, name:'Заметки', harness:'codex', folder:'/home/coder/personal', status:'idle'};
    const remote = {...local, id:3, name:'Мобильная разработка', node_id:laptop.id, folder:'/Users/dev/Projects/clients/mobile/ios'};
    const team = {...local, id:4, name:'Разработка Secretary', folder:'/home/coder/projects/secretary', status:'running'};
    await mockHost(page, [local, remote, team, {...team, id:5, name:'Тесты', parent_id:4}], {...laptop, name:'MacBook Air', online:true});
    await page.goto('https://host.test/');
    await activate(page.getByRole('button', {name:'Список сессий'}));
    for (const [session, machine] of [[local,'Host'], [remote,'MacBook Air'], [team,'Host']]) {
      const row = page.locator('aside nav a').filter({hasText:session.name});
      await page.getByRole('button', {name:'Скрыть сессию ' + session.name + ' из списка'}).click({trial:true});
      const folder = row.getByTitle(session.folder, {exact:true});
      await folder.waitFor();
      const path = await folder.boundingBox();
      const label = await row.getByText(machine, {exact:true}).first().boundingBox();
      assert.ok(Math.abs(label.y - path.y) < label.height / 2 && path.x >= label.x + label.width && path.width > 30);
      assert.equal(await folder.evaluate(el => getComputedStyle(el).direction), 'rtl');
    }
    await activate(page.getByRole('button', {name:'Показать Workers: 1'}));
    await page.getByText('Тесты', {exact:true}).waitFor();
    await activate(page.getByRole('button', {name:'Свернуть Workers: 1'}));
    await page.close();
  }
});

test('часы в главном чате и на Node открывают расписания с возвратом в чат', async t => {
  const browser = await chromium.launch({executablePath:process.env.CHROME || '/usr/bin/chromium'});
  t.after(() => browser.close());
  const page = await browser.newPage({serviceWorkers:'block', viewport:{width:320,height:640}});
  page.setDefaultTimeout(4000);
  const parent = {id:2, parent_id:1, name:'Сборка', node_id:laptop.id, harness:'codex', folder:'/work', status:'idle'};
  await mockHost(page, [parent, {...parent,id:3,parent_id:2,name:'Проверка'}]);
  for (const width of [320,1280]) for (const [id, owner] of [[1,1],[2,2],[3,2]]) {
    await page.setViewportSize({width,height:720});
    const shot = async state => {
      if (process.env.HEADER_SHOTS) await page.screenshot({path:join(process.env.HEADER_SHOTS, width+'-'+id+'-'+state+'.png')});
    };
    await page.goto('https://host.test/?session=' + id);
    const heading = page.getByRole('heading',{name:['Secretary','Сборка','Проверка'][id-1],exact:true});
    await heading.waitFor();
    const clock = page.getByRole('button',{name:'Расписания',exact:true});
    await shot('chat');
    await clock.click();
    await page.getByText('Задача ' + owner,{exact:true}).waitFor();
    assert.equal(await page.locator('summary').count(), 1);
    assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
    await shot('schedules');
    assert.equal(await page.getByRole('combobox',{name:'Сессия'}).count(), 0);
    await page.getByRole('button',{name:'Назад',exact:true}).click();
    await clock.waitFor();
    await heading.waitFor();
  }
});

test('часы в главном чате закрываются при смене чата до ответа, профиль показывает все расписания', async t => {
  const browser = await chromium.launch({executablePath:process.env.CHROME || '/usr/bin/chromium'});
  t.after(() => browser.close());
  const page = await browser.newPage({serviceWorkers:'block', viewport:{width:360,height:720}});
  page.setDefaultTimeout(5000);
  const host = await mockHost(page, [{id:2,parent_id:1,name:'Сборка',harness:'codex',folder:'/work',status:'idle'}]);
  const button = name => page.getByRole('button',{name,exact:true});
  await page.goto('https://host.test/?session=1');
  const pending = host.holdSchedules();
  await button('Расписания').click();
  await page.getByText('Загрузка расписаний…').waitFor();
  const reply = await pending;
  await page.evaluate(() => {
    history.pushState(null, '', '?session=2');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await page.getByRole('heading',{name:'Сборка',exact:true}).waitFor();
  reply();
  await button('Расписания').click();
  await page.getByText('Задача 2',{exact:true}).waitFor();
  assert.equal(await page.locator('summary').count(), 1);
  await button('Назад').click();
  await button('Список сессий').click();
  await button('Профиль').click();
  await button('Расписания').click();
  await page.getByRole('combobox',{name:'Сессия'}).waitFor();
  assert.equal(await page.locator('summary').count(), 2);
});

test('Машина в шапке открывает полный путь без дополнительной строки', async t => {
  const browser = await chromium.launch({executablePath:process.env.CHROME || '/usr/bin/chromium'});
  t.after(() => browser.close());
  for (const width of [320,390,1280]) {
    const mobile = width < 600;
    const page = await browser.newPage({viewport:{width,height:844},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
    page.setDefaultTimeout(4000);
    const local = {id:2,name:'Разработка Secretary',harness:'codex',folder:'/home/coder/projects/secretary',status:'idle'};
    const remote = {...local,id:3,name:'Сборка приложения',folder:'/Users/dev/Projects/clients/mobile/ios/Secretary',node_id:laptop.id};
    const host = await mockHost(page,[local,remote],{...laptop,name:'MacBook Air',online:true},[
      {kind:'user',text:'Проверь сборку приложения',cursor:1},
      {kind:'agent',text:'Сборка прошла. Файлы проекта не менял.',cursor:2},
    ]);
    const activate = el => mobile ? el.tap() : el.click();
    for (const session of [local,remote]) {
      await page.goto('https://host.test/?session='+session.id);
      const header = page.locator('header').filter({hasText:session.name});
      const button = header.getByRole('button',{name:'Машина и папка'});
      await button.waitFor();
      assert.equal(await page.getByText(session.folder,{exact:true}).count(),0);
      assert((await header.boundingBox()).height <= 60);
      assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
      const shot = async state => {
        if (process.env.HEADER_SHOTS) await page.screenshot({path:join(process.env.HEADER_SHOTS,width+'-'+(session.node_id?'mac':'host')+'-'+state+'.png')});
      };
      await page.getByText('Сборка прошла.',{exact:false}).first().waitFor();
      await shot('header');
      await activate(button);
      const dialog = page.getByRole('dialog',{name:'Машина и папка'});
      await dialog.getByText((session.node_id?'MacBook Air':'Host')+' · В сети',{exact:true}).waitFor();
      assert.equal(await dialog.locator('code').textContent(),session.folder);
      await page.waitForTimeout(300);
      await shot('details');
      await activate(dialog.getByRole('button',{name:'Закрыть'}));
      await dialog.waitFor({state:'hidden'});
      const running = header.getByText(session.node_id ? 'Работает' : 'Работаю…',{exact:true});
      for (const n of [1,5,11]) {
        if (n > 1) {
          host.idle();
          await running.waitFor({state:'hidden'});
        }
        host.running(session.id, n);
        await running.waitFor();
        assert(await running.evaluate(el => el.scrollWidth <= el.clientWidth));
        if (session.node_id) assert((await header.getByText(/MacBook Air/).boundingBox()).width > 20);
        const work = await running.boundingBox();
        assert.equal(await button.getAttribute('aria-haspopup'), 'dialog');
        assert.equal(await header.getByRole('button',{name:'Мои дела'}).count(), 1);
        assert.equal(await header.locator('button[aria-haspopup="dialog"]').count(), 2);
        const clock = header.getByRole('button',{name:'Расписания',exact:true});
        assert(work.x + work.width <= (await clock.boundingBox()).x);
        assert((await header.boundingBox()).height <= 60);
        await shot(n === 1 ? 'running' : 'running-' + n);
      }
      if (session.node_id) {
        host.offline();
        await running.waitFor({state:'hidden'});
        await header.getByText('MacBook Air · Не в сети').waitFor();
        await button.getByText('!').waitFor();
        await shot('offline');
      }
    }
    await page.close();
  }
});

for (const width of [320,390,1280]) test('Worker Groups: дерево без кнопки остановки '+width, {timeout:15000}, async t => {
  const browser = await chromium.launch({executablePath:process.env.CHROME || '/usr/bin/chromium', args:['--disable-background-networking']});
  t.after(() => browser.close());
  const page = await browser.newPage({serviceWorkers:'block', hasTouch:width<600, isMobile:width<600, viewport:{width,height:820}});
  page.setDefaultTimeout(4000);
  const rows = [
    {id:2, name:'Интерфейс'},
    {id:3, name:'Шапка', parent_id:2, group_lead:1},
    {id:4, name:'Очередь', parent_id:2, group_lead:1},
    {id:5, name:'Ревью', parent_id:3},
    {id:6, name:'Тесты', parent_id:4},
  ].map(s=>({folder:'/project', harness:'codex', model:'test', node_id:null, status:'running', ...s}));
  const host = await mockHost(page,rows);
  const click = l => width<600 ? l.tap() : l.click();
  const button = name => page.getByRole('button',{name,exact:true});
  await page.goto('https://host.test/');
  await click(button('Список сессий'));
  await click(button('Показать Workers: 2'));
  for (let i=0;i<2;i++) await click(button('Показать Workers: 1').first());
  await page.getByText('Тесты',{exact:true}).waitFor();
  await page.getByText('Ревью',{exact:true}).waitFor();
  assert.ok(await page.locator('nav').evaluate(n=>n.scrollWidth<=n.clientWidth));
  if (process.env.GROUP_SHOTS) await page.screenshot({path:join(process.env.GROUP_SHOTS,width+'.png')});
  assert.equal(await page.getByRole('button',{name:/Остановить группу/}).count(),0);
  assert.equal(await page.getByText('Ответственный',{exact:true}).count(),2);
  assert.ok(await button('Скрыть сессию Шапка из списка').isVisible());
  await click(button('Свернуть Workers: 1').first());
  assert.ok(await page.getByText('Тесты',{exact:true}).isVisible());
  assert.ok(!host.commands.some(c=>c.type==='stop'));
});
