// Запуск через Node.js с playwright-core и путём к временной сборке Vite.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';

const dist = process.argv[2];

for (const mobile of [false, true]) {
  test(`Машины Chromium ${mobile ? 'touch' : 'desktop'}`, async t => {
    const browser = await chromium.launch({executablePath:'/usr/bin/chromium', args:['--disable-background-networking']});
    t.after(() => browser.close());
    const page = await browser.newPage({
      serviceWorkers:'block', isMobile:mobile, hasTouch:mobile,
      viewport:mobile ? {width:390, height:844} : {width:1440, height:900},
    });
    const activate = locator => mobile ? locator.tap() : locator.click();
    page.setDefaultTimeout(4000);
    const errors = [], commands = [];
    page.on('pageerror', e => errors.push(e.stack));
    const machine = {id:'n1', name:'Laptop', home:'/home/dev', harnesses:['codex'], online:false, platform:'linux'};
    const sessions = [{id:1, secretary:true, harness:'claude', folder:'/host', model:'opus', node_id:null, status:'idle'}];
    let emit, disconnect;
    await page.route('**/*', route => {
      const {pathname} = new URL(route.request().url());
      if (pathname === '/' || pathname.startsWith('/assets/')) return route.fulfill({path:join(dist, pathname === '/' ? 'index.html' : pathname)});
      const json = pathname === '/harnesses' ? {harnesses:['claude']} :
        pathname === '/model-details' ? [{id:'test', supportedReasoningEfforts:[]}] : {};
      return route.fulfill({json});
    });
    await page.routeWebSocket('**/ws', ws => {
      disconnect = () => ws.close();
      emit = event => ws.send(JSON.stringify(event));
      ws.onMessage(data => {
        const cmd = JSON.parse(data);
        commands.push(cmd);
        const reply = {type:'reply', requestId:cmd.requestId};
        if (cmd.type === 'draft') reply.text = '';
        if (cmd.type === 'read') Object.assign(reply, {messages:[], queue:[]});
        if (cmd.type === 'pairNode') Object.assign(reply, {code:'test-secret', expiresAt:Date.now()+60000});
        if (cmd.type === 'create') {
          reply.id = sessions.length + 1;
          sessions.push({id:reply.id, name:cmd.nodeId ? 'Remote' : 'Local', folder:cmd.folder, node_id:cmd.nodeId, harness:cmd.harness, model:cmd.model, status:'idle'});
          emit({type:'sessions', sessions});
        }
        emit(reply);
        if (cmd.type === 'send') emit({type:'queue', sessionId:cmd.id, items:[{id:7, clientMessageId:cmd.clientMessageId, text:cmd.text, images:[]}]});
      });
      emit({type:'sessions', sessions});
      emit({type:'hello', messageReceipts:1, optimisticMessages:1});
      emit({type:'nodes', nodes:[machine]});
    });
    const button = name => page.getByRole('button', {name});
    await page.goto('https://host.test/');
    await activate(button('Настройки сессии'));
    await activate(button('Новый тред'));
    const folder = page.getByLabel('Папка на машине');
    const picker = page.getByRole('combobox', {name:'Машина'});
    assert.equal(await picker.inputValue(), '');
    assert.equal(await folder.inputValue(), '');
    await picker.selectOption(machine.id);
    assert.equal(await folder.inputValue(), '');
    assert(await button('Создать тред').isDisabled());
    await folder.fill('/home/dev/project');
    emit({type:'nodes', nodes:[]});
    await page.getByText('Машина недоступна. Выберите другую машину.').waitFor();
    assert(await button('Создать тред').isDisabled());
    emit({type:'nodes', nodes:[{...machine, harnesses:[]}]});
    await page.getByText('Чтобы получить список агентов').waitFor();
    assert(await button('Создать тред').isDisabled());
    emit({type:'nodes', nodes:[machine]});
    assert(await button('Claude Code').isDisabled());
    assert(await button('Codex').isEnabled());
    await activate(button('Создать тред'));
    await activate(button('Машина и папка'));
    await page.getByText(/Задания запустятся автоматически, когда /).waitFor();
    await activate(page.getByRole('dialog').getByRole('button', {name:'Закрыть'}));
    await page.getByRole('dialog').waitFor({state:'hidden'});
    const create = commands.find(c => c.type === 'create');
    assert.equal(create.nodeId, machine.id);
    assert.equal(create.folder, '/home/dev/project');
    assert.equal(create.harness, 'codex');
    // Remote Codex can prepare images offline. Only dispatch requires a live Node.
    await activate(button('Прикрепить'));
    await page.getByText('Фото', {exact:true}).waitFor();
    assert.equal(await page.getByText('Файл', {exact:true}).count(), 0);
    await page.keyboard.press('Escape');
    await page.locator('textarea').fill('offline test');
    if (mobile) await button(/^Отправить$/).tap();
    else await page.locator('textarea').press('Enter');
    await page.getByText('offline test', {exact:true}).waitFor();
    assert.equal(commands.find(c => c.type === 'send').id, 2);
    emit({type:'nodes', nodes:[{...machine, online:true}]});
    await page.getByText('Laptop · В сети', {exact:true}).waitFor();
    await page.getByText(/Задания запустятся автоматически, когда /).waitFor({state:'hidden'});
    await activate(button('Настройки сессии'));
    assert.equal(await picker.count(), 0);
    await activate(button('Новый тред'));
    assert.equal(await picker.inputValue(), machine.id);
    assert.equal(await folder.inputValue(), '');
    assert(await button('Создать тред').isDisabled());
    await activate(button('Использовать папку текущего чата'));
    assert.equal(await folder.inputValue(), create.folder);
    await picker.selectOption('');
    assert.equal(await folder.inputValue(), '');
    await activate(button('Claude Code'));
    assert(await button('Создать тред').isDisabled());
    await folder.fill('/host/local');
    await activate(button('Создать тред'));
    await page.getByRole('heading', {name:'Local'}).waitFor();
    const local = commands.filter(c => c.type === 'create').at(-1);
    assert.equal(local.nodeId, null);
    assert.equal(local.folder, '/host/local');
    assert(await button('Прикрепить').isEnabled());
    await activate(button('Список сессий'));
    await page.getByRole('link', {name:/Remote.*Laptop/}).waitFor();
    await activate(page.getByTitle('Настройки', {exact:true}));
    await activate(button('Устройства и подключения'));
    await page.getByText('Linux · codex').waitFor();
    assert.equal(await button(/Этот телефон/).count(), 0);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.NODE_SHOTS) await page.screenshot({path:process.env.NODE_SHOTS+'/devices-'+mobile+'.png'});
    await page.getByLabel('Название машины').fill('Desk');
    await activate(button('Подключить машину'));
    await page.getByText('test-secret').waitFor();
    assert.equal(commands.find(c => c.type === 'pairNode').name, 'Desk');
    assert.deepEqual(await page.locator('code').allTextContents(), [machine.home, 'bun server/node-agent.ts pair https://host.test', 'bun server/node-agent.ts pair https://host.test --replace', 'bun server/node-agent.ts run']);
    assert(!page.url().includes('test-secret'));
    page.once('dialog', d => d.dismiss());
    await activate(button('Отозвать'));
    assert(!commands.some(c => c.type === 'revokeNode'));
    page.once('dialog', d => d.accept());
    await activate(button('Отозвать'));
    await page.waitForFunction(() => !document.querySelector('button:disabled'));
    assert.equal(commands.find(c => c.type === 'revokeNode').nodeId, machine.id);
    emit({type:'nodes',nodes:[],revoked:[{id:machine.id,name:machine.name}]});
    await activate(page.getByText('Отозванные подключения · 1'));
    await page.getByText('Laptop · Доступ отозван').waitFor();
    assert.equal(await button('Отозвать').count(),0);
    await page.getByText('test-secret').waitFor();
    await disconnect();
    await page.getByText('test-secret').waitFor({state:'hidden'});
    assert.deepEqual(errors, []);
  });
}
