// HOME=$(mktemp -d) JOURNAL_BUILD=/tmp/.../dist node web/browser-tests/journal-check.cjs
// Нужны playwright-core в NODE_PATH и Chromium. JOURNAL_SHOTS задаёт каталог снимков.
const { chromium } = require('playwright-core');
const { join } = require('node:path');
const { statSync } = require('node:fs');
const { JOURNAL_BUILD: build, JOURNAL_SHOTS: shots } = process.env;
const origin = 'http://127.0.0.1:5187';
const actions = [
  ['agents', 'mcp__secretary__list', /агент|специалист/i],
  ['service', 'Bash', /служб|сервис/i],
  ['queue', 'Bash', /очеред/i],
  ['delegate', 'mcp__secretary__send', /делег|поруч|переда|отправ/i],
];
const active = 'В работе · 4';
const activeWithError = active + ' · Есть ошибки';
const done = 'Ход завершён · 4 · Есть ошибки';
const cancelled = 'Ход прерван · 4';
const task = 'Проверь службу и очередь, передай задачу агенту';
const user = text => ({ kind: 'user', text, images: [] });

async function run(browser, touch, scenario) {
  const experimentalMode = scenario === 'experimental';
  const mode = touch ? 'touch' : 'desktop';
  const page = await browser.newPage({
    serviceWorkers: 'block', timezoneId: 'UTC', locale: 'ru-RU', hasTouch: touch, isMobile: touch,
    viewport: touch ? { width: 360, height: 844 } : { width: 1366, height: 900 },
  });
  page.setDefaultTimeout(4000);
  function check(ok, label, actual = '') {
    if (!ok) {
      process.exitCode = 1;
      console.error(mode, scenario, label, actual);
    }
  }
  page.on('pageerror', e => check(false, 'Ошибка UI', e.stack));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const path = join(build, url.pathname === '/' ? 'index.html' : url.pathname);
    return statSync(path, { throwIfNoEntry: false })?.isFile()
      ? route.fulfill({ path }) : route.fulfill({ json: {} });
  });

  const sessions = ['Главный', 'Тестовый чат'].map((name, i) => ({
    id: i + 1, name, secretary: !i, status: 'idle', harness: 'codex', model: 'test',
  }));
  const history = [{ ...user(task), cursor: 1 }];
  let socket;
  const send = data => socket.send(JSON.stringify(data));
  function status(value) {
    if (value === 'running' && sessions[0].status !== 'running') sessions[0].runningSince = history.length;
    sessions[0].status = value;
    send({ type: 'sessions', sessions });
  }
  function push(item) {
    const message = { ...item, cursor: history.length + 1 };
    history.push(message);
    send({ type: 'message', sessionId: 1, message });
  }
  await page.routeWebSocket('**/ws', ws => {
    socket = ws;
    ws.onMessage(data => {
      const { type, id, requestId, before } = JSON.parse(data);
      const reply = { type: 'reply', requestId, text: '' };
      if (type === 'read') {
        reply.messages = before ? [] : id === 1 ? history : [{ ...user('Другой диалог'), cursor: 1 }];
        reply.hasMore = false;
        reply.queue = [];
      }
      if (type === 'interrupt') {
        send({ ...reply, accepted: true });
        push({ kind: 'stepEnd', since: sessions[0].runningSince });
        send({ type: 'interrupt_result', sessionId: id, requestId, outcome: 'ended' });
        status('interrupted');
      } else send(reply);
    });
    send({ type: 'hello', experimentalMode });
    status(sessions[0].status);
  });

  const rows = page.locator('[data-message]');
  const button = name => page.getByRole('button', { name, exact: true });
  const click = locator => touch ? locator.tap() : locator.click();
  const menu = () => click(button('Список сессий'));
  const shot = async name => {
    if (shots) await page.screenshot({ path: join(shots, mode + '-' + name + '.png') });
  };
  const settle = () => page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  async function settings() {
    await menu();
    await click(page.locator('[title="Настройки"]'));
    const section = page.locator('section').filter({ has: page.getByRole('heading', { name: /Это устройство/i }) });
    await section.waitFor();
    return section.getByRole('switch', { name: 'Показывать ход работы', exact: true });
  }
  let calls;
  function result(index, status) {
    const { id, time, tool } = calls[index];
    const durationMs = 1250;
    const code = tool === 'Bash' && status !== 'cancelled' ? { exitCode: status === 'failed' ? 1 : 0 } : {};
    push({ kind: 'stepResult', time: time + durationMs,
      calls: [{ id, status, durationMs, ...code, output: 'RAW_OUTPUT' }] });
  }
  function start(minute, serviceStatus) {
    status('running');
    push({ kind: 'thinking', text: 'PRIVATE_THOUGHT' });
    calls = actions.map(([action, tool], i) => ({
      action, tool, id: (minute + i).toString(16).padStart(16, '0'),
      time: Date.UTC(2026, 0, 15, 14, minute + i),
    }));
    for (const [i, { time, ...call }] of calls.entries()) {
      push({ kind: 'step', time, tool: call.tool, summary: 'RAW_SUMMARY',
        calls: [{ ...call, input: { command: 'RAW_COMMAND', args: ['RAW_PARAMETER'] } }] });
      if (i < 3) result(i, i === 1 ? serviceStatus : 'ok');
    }
  }

  const groups = rows.locator('button[aria-expanded]');
  async function inspect(label, titles) {
    await settle();
    const actual = await groups.allInnerTexts();
    check(actual.length === titles.length, label + ' — число групп', actual);
    for (const title of new Set(titles)) {
      check(await rows.getByRole('button', { name: title, exact: true }).count() ===
        titles.filter(t => t === title).length, label + ' — ' + title, actual);
    }
    const html = await page.locator('body').innerHTML();
    const cache = await page.evaluate(() => localStorage.getItem('last-chat'));
    check(cache?.includes(task), label + ' — нет истории в last-chat');
    for (const [where, data] of [['UI', html], ['last-chat', cache || '']]) {
      const leak = data.match(/RAW_\w+|PRIVATE_THOUGHT/);
      check(!leak, label + ' — утечка в ' + where, leak?.[0]);
    }
    check(!/mcp__secretary__|00000000000000[0-9a-f]{2}/i.test(html),
      label + ' — технические данные в UI');
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      label + ' — горизонтальная прокрутка');
  }

  async function expand(label, titles, minute, service, last) {
    await groups.last().waitFor();
    await inspect(label, titles);
    const group = groups.last();
    const block = rows.filter({ has: page.locator('button[aria-expanded]') }).last();
    const lines = block.getByRole('listitem');
    check(await group.getAttribute('aria-expanded') === 'false' && !await lines.count(),
      label + ' — ожидалась свёрнутая группа');
    await shot(label);
    await click(group);
    await inspect(label + ' раскрыто', titles);
    const texts = await lines.allInnerTexts();
    check(await group.getAttribute('aria-expanded') === 'true' && texts.length === 4,
      label + ' — ожидались четыре строки', texts);
    const tools = ['MCP · list', 'Bash', 'Bash', 'MCP · send'];
    const statuses = ['Готово', service, 'Готово', last];
    for (const [i, text] of texts.entries()) {
      const line = lines.nth(i);
      const accessible = await line.ariaSnapshot();
      check(actions[i]?.[2].test(text) && text.includes('14:' + (minute + i)) &&
        text.includes(statuses[i]), label + ' — действие, время и статус', accessible);
      check(await line.getByText(tools[i], { exact: true }).isVisible(),
        label + ' — ожидался инструмент ' + tools[i], accessible);
      const box = await line.boundingBox();
      check(box && box.x >= 0 && box.x + box.width <= page.viewportSize().width,
        label + ' — строка выходит за границы экрана', box);
    }
    await shot(label + '-expanded');
    await click(group);
  }

  async function checkSummary() {
    const text = 'Проверяю состояние очереди';
    const summary = { kind: 'progress', source: 'codex', text };
    const journal = experimentalMode ? [] : [done];
    async function verify(label, visible, titles = journal) {
      await inspect(label, titles);
      const messages = await rows.allInnerTexts();
      check(messages.every(message => message.trim()), label + ' — пустой блок', messages);
      const count = messages.join('\n').split(text).length - 1;
      check(count === Number(visible), label + ' — число сводок', count);
      if (visible) {
        const item = rows.filter({ hasText: text }).first();
        check(await item.isVisible(), label + ' — сводка не видна');
        if (await item.isVisible()) await item.scrollIntoViewIfNeeded();
      }
      if (!titles.length) {
        check(!/Ход завершён|Ход прерван|В работе ·|Проверка службы|Поручение специалисту/.test(messages.join(' ')),
          label + ' — виден журнал', messages);
      }
    }
    await verify('Активные инструменты', false, experimentalMode ? [] : [activeWithError]);
    result(3, 'ok');
    push({ kind: 'agent', text: 'Задача передана.' });
    status('idle');
    push(user('Проверь очередь ещё раз'));
    status('running');
    push({ kind: 'thinking', text: 'PRIVATE_THOUGHT' });
    await verify('Старое thinking', false);
    push(summary);
    await verify('Публичная сводка', true);
    await shot('summary-' + scenario);
    push({ kind: 'agent', progress: true, text });
    await verify('Дубль в сообщении агента', true);
    await page.reload();
    await rows.getByText(task).waitFor();
    await verify('Сводка из истории', true);

    const toggle = await settings();
    check(await toggle.isChecked(), 'Показ сводки включён по умолчанию');
    await click(toggle);
    await click(button('Назад'));
    await verify('Скрытие сводки', false, []);
    const extra = 'Сверяю число задач';
    push({ ...summary, text: extra });
    await verify('Новая сводка при выключенном показе', false, []);
    check(!await rows.getByText(extra).count(), 'Видна новая сводка при выключенном показе');
    await page.reload();
    await rows.getByText(task).waitFor();
    await verify('Сводка скрыта после перезагрузки', false, []);
    check(!await rows.getByText(extra).count(), 'Видна новая сводка после перезагрузки');
    const off = await settings();
    check(!await off.isChecked(), 'Показ сводки остался выключен');
    await click(off);
    await click(button('Назад'));
    await verify('Возврат сводки', true);
  }

  await page.goto(origin);
  await rows.getByText(task).waitFor();
  if (scenario === 'inside-call') {
    const intro = 'Сейчас проверю.';
    const final = 'Готово. Проверил службу и очередь.';
    const title = 'Ход завершён · 2';
    const sendCall = {tool:'mcp__secretary__send', action:'delegate', id:'0000000000000001'};
    const readCall = {tool:'mcp__secretary__read', id:'0000000000000002'};
    status('running');
    push({kind:'step',journalSince:sessions[0].runningSince,tool:sendCall.tool,calls:[sendCall]});
    push({kind:'agent', text:intro});
    await rows.getByText(intro,{exact:true}).waitFor();
    push({kind:'stepResult',calls:[{id:sendCall.id,status:'ok'}]});
    push({kind:'step',journalSince:sessions[0].runningSince,tool:readCall.tool,calls:[readCall]});
    await button('В работе · 2').waitFor();
    check(!await page.getByText('Выполняю задачу…',{exact:true}).count(),'Двойной индикатор');
    push({kind:'stepResult',calls:[{id:readCall.id,status:'ok'}]});
    push({kind:'agent',text:final});
    status('idle');
    const verify = async () => {
      await rows.getByText(final,{exact:true}).waitFor();
      await button(title).waitFor();
      check(await rows.getByText(intro,{exact:true}).count() === 1,'Промежуточная реплика');
      check(await rows.getByRole('button',{name:/Ход завершён/}).count() === 1,'Один журнал');
    };
    await verify();
    await shot('combined');
    await click(button(title));
    await rows.getByRole('list',{name:'Шаги'}).waitFor();
    await shot('combined-open');
    const old = socket;
    await socket.close();
    for (let i=0;socket===old && i<100;i++) await page.waitForTimeout(100);
    check(socket !== old, 'Переподключение');
    await verify();
    await page.reload();
    await verify();
    await page.close();
    return;
  }
  if (scenario === 'single-cancel') {
    start(10, 'cancelled');
    const text = 'Проверяю состояние очереди';
    push({ kind: 'progress', source: 'codex', text });
    await rows.getByText(text, { exact: false }).waitFor();
    await expand('summary-active', [active], 10, 'Отменено', 'В работе');
    push({ kind: 'agent', progress: true, text });
    await inspect('Дубль сводки во время работы', [active]);
    result(3, 'ok');
    push({ kind: 'agent', text: 'Проверку службы отменили. Задача передана.' });
    status('idle');
    await rows.getByText('Проверку службы отменили.', { exact: false }).waitFor();
    await expand('single-cancel', ['Ход завершён · 4'], 10, 'Отменено', 'Готово');
    await page.close();
    return;
  }
  start(10, 'failed');
  if (scenario !== 'journal') {
    await checkSummary();
    await page.close();
    return;
  }
  await expand('active', [activeWithError], 10, 'Ошибка', 'В работе');
  result(3, 'ok');
  push({ kind: 'agent', text: 'Задача передана. Службу нужно проверить повторно.' });
  status('idle');
  await rows.getByText('Задача передана.', { exact: false }).waitFor();
  await expand('done', [done], 10, 'Ошибка', 'Готово');

  push(user('Повтори проверку'));
  start(20, 'ok');
  await button(active).waitFor();
  await inspect('Второй ход', [done, active]);
  await click(button('Остановить текущий ход'));
  await button('Остановить текущий ход').waitFor({ state: 'hidden' });
  await expand('cancelled', [done, cancelled], 20, 'Готово', 'Отменено');
  await page.reload();
  await rows.getByText('Повтори проверку').waitFor();
  await expand('reload', [done, cancelled], 20, 'Готово', 'Отменено');

  const toggle = await settings();
  check(await toggle.isChecked(), 'Показ шагов по умолчанию');
  await toggle.scrollIntoViewIfNeeded();
  await shot('settings');
  await click(toggle);
  await click(button('Назад'));
  async function hidden(label) {
    await rows.getByText('Повтори проверку').waitFor();
    await inspect(label, []);
    check(await rows.count() === 3 && !await rows.getByText(/Ход завершён|В работе/).count(),
      label + ' — остались шаги', await rows.allInnerTexts());
  }
  await hidden('Выключено');
  await shot('off');
  await page.reload();
  await hidden('Выключено после перезагрузки');
  const off = await settings();
  check(!await off.isChecked(), 'Настройка после перезагрузки');
  await click(off);
  await click(button('Назад'));
  await inspect('Повторное включение', [done, cancelled]);
  await page.close();
  console.log(mode, 'сценарий завершён');
}

(async () => {
  statSync(join(build, 'index.html'));
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium' });
  try {
    for (const touch of [false, true]) {
      for (const scenario of ['inside-call', 'single-cancel', 'normal', 'experimental', 'journal']) {
        await run(browser, touch, scenario);
      }
    }
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
