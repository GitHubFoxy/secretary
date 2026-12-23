// node working-check.cjs <временная сборка> [каталог снимков], с внешним playwright-core
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');

const names = ['Разработка', 'Проверка сборки', 'Поиск билетов', 'Анализ журнала',
  'План поездки', 'Обновление календаря', 'Перевод', 'Скрытая задача'];

function sessions(count) {
  return [
    {id:1, secretary:true, internal:true, name:'Secretary'},
    ...['idle', 'interrupted', 'stopped'].map((status, i) => ({
      id:3+i, parent_id:1, name:'Неактивный ' + i, status,
    })),
    ...Array.from({length:Math.max(count, names.length)}, (_, i) => ({
      id:6+i, parent_id:i === 0 ? null : i === 2 ? 1 : 6, hidden:i === 7, node_id:i === 0 ? 'mac' : null, folder:'/project',
      name:names[i] || 'Задача ' + (i+1), status:i < count ? 'running' : 'idle',
    })),
  ].map(s => ({harness:'codex', model:'test', status:'running', ...s}));
}

async function check(browser, width) {
  const mobile = width < 500;
  const page = await browser.newPage({
    viewport:{width, height:width === 320 ? 640 : 844},
    isMobile:mobile, hasTouch:mobile, serviceWorkers:'block',
  });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.stack));
  await page.route('**/*', route => {
    const {pathname} = new URL(route.request().url());
    if (pathname === '/' || pathname.startsWith('/assets/') || pathname === '/build-version.json')
      return route.fulfill({path:path.join(process.argv[2], pathname === '/' ? 'index.html' : pathname)});
    return route.fulfill({json:{}});
  });
  let disconnect, offline = false, update, broadcast, includeReply = false;
  const seen = [];
  await page.exposeFunction('wasSeen', cursor => seen.includes(cursor));
  await page.addInitScript(() => {
    localStorage.setItem('browser-notifications', 'true');
    window.Notification = class {
      static permission = 'granted';
      constructor() { window.card = this; }
      close() {}
    };
  });
  const drafts = new Map();
  await page.routeWebSocket('**/*', ws => {
    if (offline) return;
    disconnect = () => { offline = true; return ws.close(); };
    const send = event => ws.send(JSON.stringify(event));
    ws.onMessage(data => {
      const {type, id, requestId, text, cursor} = JSON.parse(data);
      if (type === 'todo') return send({type:'reply',requestId,items:[]});
      if (type === 'replySeen') seen.push(cursor);
      if (type === 'draftSave') drafts.set(id, text);
      const messages = type === 'read' ? Array.from({length:id === 1 ? 30 : 1}, (_, i) => ({
        cursor:i+1, kind:'user', images:[], text:id === 1 ? 'Сообщение ' + (i+1) : 'Чат ' + id,
      })) : [];
      if (includeReply && type === 'read' && id === 1) messages.push({cursor:31,kind:'agent',text:'Ответ в конце истории'});
      send({type:'reply', requestId, text:drafts.get(id) || '', messages, queue:[], hasMore:false});
    });
    broadcast = send;
    send({type:'hello', replyHost:'sheet', replyCursor:0});
    update = count => send({type:'sessions', sessions:sessions(count)});
    send({type:'nodes', nodes:[{id:'mac', name:'MacBook Air', online:true, platform:'darwin', home:'/Users/dev', harnesses:['codex']}]});
    update(8);
  });
  await page.goto('http://localhost/');
  const press = button => mobile ? button.tap() : button.click();
  const header = page.locator('header');
  const forms = {1:'агент',2:'агента',5:'агентов',7:'агентов',8:'агентов',11:'агентов',21:'агент',60:'агентов'};
  const counter = n => header.getByRole('button', { name: n + ' ' + forms[n], exact: true });
  const dialog = page.getByRole('dialog', {name:'Сейчас работают', exact:true});
  const row = name => dialog.getByRole('button', {name:new RegExp('^' + name)});
  const closed = () => dialog.waitFor({state:'hidden'});
  const shot = async state => {
    if (process.argv[3]) await page.screenshot({path:path.join(process.argv[3], 'working-' + width + '-' + state + '.png')});
  };
  const chat = page.locator('[aria-live="polite"].overscroll-contain');
  const input = page.locator('textarea:visible');
  await chat.getByText('Сообщение 30', {exact:true}).waitFor();
  assert.equal(await counter(8).count(), 1, await header.innerText());
  async function checkRows(status, n) {
    const title = header.getByRole('heading', {name:'Secretary'});
    const name = await title.boundingBox();
    const state = await status.boundingBox();
    assert(state.x > name.x + name.width && Math.abs(state.y + state.height/2 - name.y - name.height/2) < 2);
    for (const el of [title, status]) assert(await el.evaluate(e => e.scrollWidth <= e.clientWidth));
    assert(state.x + state.width <= (await header.getByRole('button',{name:/Заметки/}).boundingBox()).x);
    if (!n) return assert.equal(await header.getByRole('button',{name:/агент/}).count(), 0);
    const count = await counter(n).boundingBox();
    assert.equal(count.x, name.x);
    assert(count.y >= name.y + name.height && count.y + count.height <= (await header.boundingBox()).height);
  }
  for (const n of [0,1,2,5,7,11,21]) {
    const list = sessions(n);
    list[0].status = 'idle';
    broadcast({type:'sessions',sessions:list});
    const status = header.getByRole('status', {name:'Связь с Host установлена'});
    await status.getByText('На связи', {exact:true}).waitFor();
    if (n) await counter(n).waitFor();
    assert.equal((await status.innerText()).trim(), 'На связи');
    await checkRows(status, n);
    if (!n) await shot('zero');
    if (n === 7) {
      await shot('seven');
      await press(counter(n));
      await dialog.waitFor();
      await press(dialog.getByRole('button',{name:/Закрыть/i}));
      await closed();
    }
  }
  update(2);
  await counter(2).waitFor();
  const chevron = counter(2).locator('svg[aria-hidden="true"]');
  assert.equal(await chevron.count(), 1);
  await shot('counter');
  await press(chevron);
  await dialog.waitFor();
  await press(dialog.getByRole('button', {name:/Закрыть/i}));
  await closed();
  update(8);
  await counter(8).waitFor();
  const draft = 'А кто проверяет билеты?';
  // В мобильном Chromium без экранной клавиатуры эмулируем её влияние на visualViewport.
  if (mobile) await page.evaluate(() => {
    const viewport = window.visualViewport;
    const height = viewport.height;
    const input = document.querySelector('#message');
    function resize() {
      Object.defineProperty(viewport, 'height', {configurable:true, value:height - (input.matches(':focus') ? 260 : 0)});
      viewport.dispatchEvent(new Event('resize'));
    }
    input.addEventListener('focus', resize);
    input.addEventListener('blur', resize);
  });
  await input.fill(draft);
  const photo = page.getByRole('button', {name:'Разметить изображение'});
  await input.evaluate(field => {
    const data = new DataTransfer();
    const png = document.createElement('canvas').toDataURL().split(',')[1];
    data.items.add(new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], 'draft.png', {type:'image/png'}));
    field.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data}));
  });
  await photo.waitFor();
  const top = await chat.evaluate(el => el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight)/2));
  assert(top > 100);
  await page.getByLabel('К последнему сообщению').waitFor();
  async function preserved() {
    assert.equal(await input.inputValue(), draft);
    assert(Math.abs(await chat.evaluate(el => el.scrollTop) - top) <= 1, 'Сместилась история Secretary');
  }
  async function open() {
    await input.focus();
    if (mobile) await page.waitForFunction(() => {
      const field = document.activeElement;
      return field.matches('#message') && visualViewport.height < innerHeight &&
        field.getBoundingClientRect().bottom <= visualViewport.height;
    });
    await press(counter(8));
    await dialog.waitFor();
    assert(await dialog.evaluate(el => el.matches('dialog[open]') && el.contains(document.activeElement)));
  }
  await open();
  for (const name of names) await row(name).waitFor();
  const close = dialog.getByRole('button', {name:/Закрыть/i});
  await close.waitFor();
  assert.equal(await dialog.getByRole('button').count(), 9);
  await shot('open');
  await press(close);
  await closed();
  await preserved();

  await open();
  update(1);
  await counter(1).waitFor();
  await row(names[0]).waitFor();
  assert.equal(await dialog.getByRole('button').count(), 2);
  update(0);
  await header.getByText('На связи', {exact:true}).waitFor();
  await dialog.getByText('Все завершили работу').waitFor();
  assert.equal(await dialog.getByRole('button').count(), 1);
  await shot('empty');
  await press(close);
  await closed();
  assert.equal(await header.locator('button[aria-haspopup=dialog]').filter({hasText:/агент/}).count(), 0);
  await preserved();

  update(8);
  await open();
  update(60);
  await counter(60).waitFor();
  const rows = dialog.getByRole('button').filter({hasText:/Задача/});
  await row('Задача 60').waitFor();
  assert.equal(await dialog.getByRole('button').count(), 61);
  assert(await dialog.evaluate(el => {
    const r = el.getBoundingClientRect();
    return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
      el.scrollWidth <= el.clientWidth && document.body.scrollWidth <= innerWidth;
  }), 'Шторка выходит за границы экрана');
  const last = rows.last();
  const before = await last.boundingBox();
  await last.scrollIntoViewIfNeeded();
  assert((await last.boundingBox()).y < before.y, 'Список не прокрутился');
  await last.click({trial:true});
  await shot('long');
  update(8);
  await counter(8).waitFor();
  await press(close);
  await closed();
  await preserved();

  for (const [i, state] of [[1,'worker'], [2,'specialist'], [0,'macbook']]) {
    await open();
    await press(row(names[i]));
    await closed();
    await chat.getByText('Чат ' + (6+i), {exact:true}).waitFor();
    await header.getByText(names[i], {exact:true}).waitFor();
    assert.equal(await counter(8).count(), 0, await header.innerText());
    await header.getByText(i === 0 ? 'Работает' : 'Работаю…', {exact:true}).waitFor();
    if (i === 0) await header.getByText('MacBook Air · В сети').waitFor();
    assert.equal(await input.inputValue(), '');
    assert.equal(await photo.count(), 0);
    await shot(state);
    await page.goBack();
    await chat.getByText('Сообщение 30', {exact:true}).waitFor();
    await header.getByText('Secretary', {exact:true}).waitFor();
    await counter(8).waitFor();
    await preserved();
    await photo.waitFor();
  }
  await shot('return');

  await chat.evaluate(el => el.scrollTop = el.scrollHeight);
  await open();
  includeReply = true;
  broadcast({type:'message',sessionId:1,message:{cursor:31,kind:'agent',text:'Ответ в конце истории'}});
  broadcast({type:'secretary_reply',cursor:31,text:'Ответ в конце истории'});
  await page.waitForFunction(() => !!window.card?.onclick);
  assert(!seen.includes(31), 'Шторка закрывает ответ');
  await chat.evaluate(el => el.scrollTop = 0);
  await press(row(names[1]));
  await chat.getByText('Чат 7', {exact:true}).waitFor();
  await page.evaluate(() => window.card.onclick());
  const destination = chat.getByText('Ответ в конце истории', {exact:true});
  await destination.waitFor();
  await page.waitForFunction(() => {
    const row = document.querySelector('[data-reply="31"]');
    return row && row.getBoundingClientRect().top >= document.querySelector('header').getBoundingClientRect().bottom && row.getBoundingClientRect().bottom <= document.querySelector('#message').getBoundingClientRect().top;
  });
  assert.equal(await input.inputValue(), draft);
  await press(photo);
  const editor = page.getByRole('dialog', {name:'Редактор изображения'});
  await editor.waitFor();
  await page.evaluate(() => window.card = null);
  const reply = {cursor:32, kind:'agent', text:'Ответ за редактором'};
  broadcast({type:'message', sessionId:1, message:reply});
  broadcast({type:'secretary_reply', cursor:reply.cursor, text:reply.text});
  await chat.locator('[data-reply="32"]').waitFor();
  await chat.evaluate(el => el.scrollTop = el.scrollHeight);
  await page.waitForFunction(cursor => !!window.card?.onclick || window.wasSeen(cursor), reply.cursor);
  assert(!seen.includes(reply.cursor), 'Редактор закрывает ответ');
  await press(editor.getByRole('button', {name:'Закрыть'}));
  await editor.waitFor({state:'hidden'});
  await page.waitForFunction(cursor => window.wasSeen(cursor), reply.cursor);
  await press(header.getByRole('button',{name:'Мои дела'}));
  const todo = page.getByRole('dialog',{name:'Мои дела'});
  await todo.waitFor();
  await page.evaluate(()=>window.card=null);
  broadcast({type:'message',sessionId:1,message:{cursor:33,kind:'agent',text:'Ответ за списком дел'}});
  broadcast({type:'secretary_reply',cursor:33,text:'Ответ за списком дел'});
  await chat.locator('[data-reply="33"]').waitFor();
  await chat.evaluate(el=>el.scrollTop=el.scrollHeight);
  await page.waitForFunction(()=>!!window.card?.onclick || window.wasSeen(33));
  assert(!seen.includes(33),'Список дел закрывает ответ');
  await press(todo.getByRole('button',{name:'Закрыть'}));
  await page.waitForFunction(()=>window.wasSeen(33));
  update(7);
  await counter(7).waitFor();
  await disconnect();
  const lost = header.getByRole('status', {name:'Нет связи с Host'});
  await lost.waitFor();
  assert.match(await lost.innerText(), /Нет связи/);
  await checkRows(lost, 7);
  await shot('offline');
  assert.deepEqual(errors, []);
  await page.close();
  console.log(width, 'OK');
}

(async () => {
  const browser = await chromium.launch({headless:!process.env.DISPLAY, executablePath:process.env.CHROMIUM || '/usr/bin/chromium'});
  try {
    for (const width of [320, 390, 1280]) {
      try { await check(browser, width); }
      catch (error) { console.error(width, error); process.exitCode = 1; }
    }
  } finally {
    await browser.close();
  }
})();
