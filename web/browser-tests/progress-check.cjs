// HOME=$(mktemp -d) PROGRESS_BUILD=/tmp/.../dist node web/browser-tests/progress-check.cjs
// Нужны playwright-core в NODE_PATH и Chromium. PROGRESS_SHOTS задаёт каталог снимков.
const { chromium } = require('playwright-core');
const { join } = require('node:path');
const { statSync } = require('node:fs');
const { PROGRESS_BUILD: build, PROGRESS_SHOTS: shots } = process.env;
const origin = 'http://127.0.0.1:5187';
const tool = 'mcp__secretary__send';
const step = summary => ({ kind: 'step', tool, summary: 'RAW_' + summary });
const thinking = { kind: 'thinking', text: 'PRIVATE_THOUGHT' };
const report = text => ({ kind: 'report', text, report: { id: 2, harness: 'codex', folder: '/demo' } });
const answer = { kind: 'agent', text: 'Готово' };
const user = text => ({ kind: 'user', text, images: [] });

async function run(browser, touch) {
  const mode = touch ? 'touch' : 'desktop';
  const page = await browser.newPage({
    serviceWorkers: 'block', hasTouch: touch, isMobile: touch,
    viewport: touch ? { width: 390, height: 844 } : { width: 1366, height: 900 },
  });
  page.setDefaultTimeout(4000);
  function check(ok, label, actual = '') {
    if (!ok) {
      process.exitCode = 1;
      console.error(mode, label, actual);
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
  const history = [{ ...user('Задача'), cursor: 1 }];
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
        send({ type: 'interrupt_result', sessionId: id, requestId, outcome: 'ended' });
        status('interrupted');
      } else send(reply);
    });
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
  const title = 'Шаги завершены · 1';
  const pair = 'Шаги завершены · 2';
  async function inspect(label, expected) {
    await settle();
    const texts = (await rows.allInnerTexts()).map(s => s.trim().replace(/^[▸▾]\s*/, ''));
    const leaks = (await page.locator('body').innerHTML()).match(/RAW_\w+|PRIVATE_THOUGHT|mcp__secretary__send|NO_REPLY/g);
    check(!leaks, label + ' — утечка', [...new Set(leaks)]);
    if (expected) {
      check(texts.length === expected.length && expected.every((s, i) =>
        s instanceof RegExp ? s.test(texts[i]) : texts[i] === s), label, texts);
      check(await rows.locator('[aria-expanded=true], .animate-spin, .animate-pulse').count() === 0,
        label + ' — активный индикатор или открытая группа');
    }
    return texts;
  }
  async function settings() {
    await menu();
    await click(page.locator('[title="Настройки"]'));
    const section = page.locator('section').filter({ has: page.getByRole('heading', { name: /Это устройство/i }) });
    await section.waitFor();
    return section.getByRole('switch', { name: 'Показывать ход работы', exact: true });
  }
  await page.goto(origin);
  await rows.getByText('Задача').waitFor();
  status('running');
  push(step('delegate'));
  const live = await inspect('Делегирование');
  check(live.length === 2 && /Отправка сообщения агенту/.test(live[1]), 'Название делегирования', live);
  await shot('live');
  push({kind:'writing'});
  await inspect('Подготовка ответа', ['Задача', title, 'Готовлю ответ…']);
  push(thinking);
  await inspect('Размышление');
  push(step('repeat'));
  push(answer);
  status('idle');
  const done = ['Задача', pair, 'Готово'];
  await inspect('Ответ', done);
  await shot('history');
  const group = button(pair);
  check(await group.count() === 1, 'Нет доступной кнопки шагов');
  if (await group.count() === 1) {
    check(await group.getAttribute('aria-expanded') === 'false', 'Группа должна быть свёрнута');
    await click(group);
    const opened = await inspect('Раскрытие');
    check(/Отправка сообщения агенту/.test(opened[1]) && await group.getAttribute('aria-expanded') === 'true',
      'Нет названия делегирования', opened);
    const names = opened[1].replace(pair, '').split('\n').map(s => s.trim()).filter(Boolean);
    check(names.length === 2 && names[0] === names[1], 'Одинаковые названия для разных summary', names);
    await shot('expanded');
    await click(group);
  }

  status('running');
  push(report('Отчёт А'));
  push(step('second'));
  push(report('Отчёт Б'));
  push(thinking);
  status('idle'); // NO_REPLY не передаётся по WS.
  const reports = [...done, /Отчёт А/, title, /Отчёт Б/];
  await inspect('Отчёты и NO_REPLY', reports);
  const cache = await page.evaluate(() => localStorage.getItem('last-chat'));
  check(cache && !/RAW_|PRIVATE_THOUGHT/.test(cache), 'Скрытые данные в кеше');
  await shot('reports');
  await menu();
  await click(page.getByRole('navigation').getByText('Тестовый чат', { exact: true }));
  await rows.getByText('Другой диалог').waitFor();
  await inspect('Другой чат', ['Другой диалог']);
  await menu();
  await click(button('Открыть основной чат'));
  await rows.getByText('Отчёт Б').waitFor();
  await inspect('Возврат', reports);
  await page.reload();
  await rows.getByText('Отчёт Б').waitFor();
  await inspect('Reload', reports);
  await socket.close();
  history.push({ ...user('После обрыва'), cursor: history.length + 1 });
  await rows.getByText('После обрыва').waitFor();
  await inspect('Reconnect', [...reports, 'После обрыва']);

  status('running');
  push(step('stop'));
  await click(button('Остановить текущий ход'));
  await button('Остановить текущий ход').waitFor({ state: 'hidden' });
  const stopped = [...reports, 'После обрыва', title];
  await inspect('Остановка', stopped);
  push(user('Повтор'));
  status('running');
  push(step('error'));
  push({ kind: 'error', text: 'Ошибка теста' });
  status('idle');
  await inspect('Ошибка', [...stopped, 'Повтор', title, /Ошибка теста/]);

  status('running');
  push(step('active'));
  await inspect('Активный шаг перед выключением');
  const toggle = await settings();
  check(await toggle.count() === 1, 'Нет переключателя в разделе «Это устройство»');
  if (await toggle.count() === 1) {
    check(await toggle.evaluate(el => el.matches('input[type=checkbox]:checked')), 'Ожидался включённый checkbox');
    await toggle.scrollIntoViewIfNeeded();
    await shot('settings');
    const storage = () => page.evaluate(() => localStorage.getItem('secretary-show-progress'));
    const hidden = ['Задача', 'Готово', /Отчёт А/, /Отчёт Б/, 'После обрыва', 'Повтор', /Ошибка теста/];
    await click(toggle);
    check(await storage() === '0' && !await toggle.isChecked(), 'Выключение');
    await click(button('Назад'));
    await inspect('Скрытие текущего шага и истории', hidden);
    push(step('disabled'));
    await inspect('Новый шаг при выключенной настройке', hidden);
    await shot('off');
    await page.reload();
    await rows.getByText('Задача').waitFor();
    await inspect('Выключено после reload', hidden);
    const off = await settings();
    check(!await off.isChecked(), 'Состояние после reload');
    await click(off);
    check(await storage() === '1' && await off.isChecked(), 'Включение');
    await click(button('Назад'));
    const restored = [...stopped, 'Повтор', title, /Ошибка теста/];
    await inspect('Включение посреди хода не оживляет старый инструмент', restored);
    push(step('new'));
    const active = await inspect('Новый шаг после включения');
    check(active.length === restored.length + 1 && active.at(-1).includes('В работе · Отправка сообщения агенту'), 'Текущий шаг', active);
    status('idle');
    await inspect('Новый шаг завершён', [...restored, 'Шаги завершены · 3']);
  }
  await page.close();
  console.log(mode, 'сценарий завершён');
}

(async () => {
  statSync(join(build, 'index.html'));
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium' });
  try {
    for (const touch of [false, true]) await run(browser, touch);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
