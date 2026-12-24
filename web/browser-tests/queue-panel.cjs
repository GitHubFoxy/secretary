const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const [, , dist, screens] = process.argv;
assert(dist && screens, 'node browser-tests/queue-panel.cjs /path/to/dist /path/to/screens');
fs.accessSync(path.join(dist, 'index.html'));
fs.mkdirSync(screens, { recursive: true });

const origin = 'http://localhost';
const specialist = { id: 2, harness: 'codex', folder: '/tmp' };
const sessions = [
  { id: 1, secretary: true, name: 'Основной', harness: 'codex' },
  { ...specialist, name: 'Специалист', parent_id: 1 },
].map(s => ({ ...s, status: 'running', model: 'test' }));

function pending(id, text, urgent = false) {
  return { id, text, urgent, images: [], files: [], voice: false };
}

function pendingReport(id, text) {
  return { ...pending(id, '[report #2 codex /tmp] ' + text), reportText: text, report: specialist, delivering: false };
}

async function scenario(browser, width) {
  const touch = width < 600;
  const page = await browser.newPage({
    viewport: { width, height: width === 320 ? 640 : 844 },
    hasTouch: touch, isMobile: touch, serviceWorkers: 'block',
  });
  page.setDefaultTimeout(4000);
  const errors = [];
  let stage = 'Загрузка';
  page.on('pageerror', e => errors.push({ stage, error: e.stack }));
  const shot = name => page.screenshot({ path: path.join(screens, width + '-' + name + '.png') });
  const press = button => touch ? button.tap() : button.click();
  const first = pending(31, 'Проверь план ' + 'и уточни сроки '.repeat(70) + 'x'.repeat(100) + ' конец задания');
  const second = pending(79, 'Сверь итоговую сумму');
  const report = { ...pendingReport(52, 'Проверка завершена'), mode: 'steer', delivering: false };
  const urgent = pending(91, 'Срочное поручение', true);
  const other = pending(98, 'Задача специалиста');
  const main = {
    messages: Array.from({ length: 20 }, (_, i) => ({
      kind: 'user', cursor: i + 1, text: 'История ' + (i + 1) + ' — ' + 'подробности '.repeat(12), images: [],
    })),
    queue: [first, report, second],
  };
  const chats = { 1: main, 2: { messages: [], queue: [urgent, other] } };
  const sent = [];
  const commands = new EventEmitter();
  let socket, rejection;
  const emit = event => socket.send(JSON.stringify(event));
  function queue(...items) {
    main.queue = items;
    emit({ type: 'queue', sessionId: 1, items });
  }
  function message(fields) {
    const message = { cursor: main.messages.at(-1).cursor + 1, ...fields };
    main.messages.push(message);
    emit({ type: 'message', sessionId: 1, message });
  }

  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const file = path.join(dist, url.pathname === '/' ? 'index.html' : url.pathname);
    return fs.existsSync(file) && fs.statSync(file).isFile()
      ? route.fulfill({ path: file }) : route.fulfill({ json: {} });
  });
  await page.routeWebSocket('**/*', ws => {
    socket = ws;
    ws.onMessage(data => {
      const cmd = JSON.parse(data);
      if (cmd.type === 'sendQueued' || cmd.type === 'send') {
        sent.push(cmd);
        commands.emit('send', cmd);
        if (rejection) return ws.send(JSON.stringify({type:'error', message:rejection, requestId:cmd.requestId}));
      }
      const body = cmd.type === 'read' ? { ...chats[cmd.id], hasMore: false } : { text: '' };
      ws.send(JSON.stringify({ type: 'reply', requestId: cmd.requestId, ...body }));
    });
    emit({ type: 'hello' });
    emit({ type: 'sessions', sessions });
  });

  const panel = page.locator('section[aria-label="Очередь сообщений"]');
  const header = panel.getByRole('button', { name: /Очередь/ });
  const rows = panel.locator('ol > li');
  const history = page.locator('[data-message]');
  const send = row => row.getByRole('button', { name: 'Отправить сейчас', exact: true });
  async function check(...items) {
    await panel.waitFor();
    await rows.nth(items.length - 1).waitFor();
    assert.equal(await header.getAttribute('aria-expanded'), 'true');
    assert.match(await header.innerText(), new RegExp('Очередь[^0-9]*' + items.length + '(?![0-9])'));
    assert.equal(await rows.count(), items.length);
    assert.doesNotMatch(await panel.innerText(), /\[report |Проверка завершена/);
    for (const [i, item] of items.entries()) {
      const row = rows.nth(i);
      assert.ok((await row.innerText()).includes(item.text.slice(0, 10)), item.text.slice(0, 10));
      assert.equal(await row.locator('button[aria-expanded]').getAttribute('aria-expanded'), 'false');
      assert.equal(await send(row).isVisible(), !item.urgent);
      assert.equal(await history.filter({ hasText: item.text.slice(0, 10) }).count(), 0);
    }
  }

  try {
    // Воспроизводим запоздалый scroll после уничтожения списка предыдущего чата.
    await page.addInitScript(() => {
      window.WebSocket = class extends WebSocket {
        constructor(...args) {
          super(...args);
          window.chatSocket = this;
        }
      };
      const add = Element.prototype.addEventListener;
      const listeners = new WeakMap();
      Element.prototype.addEventListener = function(type, listener, options) {
        if (type === 'scroll') listeners.set(this, listener);
        return add.call(this, type, listener, options);
      };
      window.saveScroll = el => {
        const listener = listeners.get(el);
        window.lateScroll = () => {
          if (el.isConnected) throw new Error('Старый список ещё подключён');
          return listener.call(el, new Event('scroll'));
        };
      };
    });
    await page.goto(origin);
    await history.filter({ hasText: 'История 20' }).waitFor();
    await check(first, second);
    await history.filter({ hasText: 'Проверка завершена' }).waitFor();
    const card = history.filter({ hasText: report.reportText });
    await card.getByText('Ждёт ближайшего шага').waitFor();
    assert.equal(await send(card).count(), 0);
    await shot('initial');
    const preview = rows.first().locator('button[aria-expanded]');
    await press(preview);
    assert.equal(await preview.getAttribute('aria-expanded'), 'true');
    assert.ok((await rows.first().innerText()).includes(first.text));
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await shot('expanded');
    const ol = panel.locator('ol');
    await ol.evaluate(el => { el.scrollTop = el.scrollHeight; });
    assert.ok(await ol.evaluate(el => el.scrollTop > 0));
    await shot('long-end');
    await ol.evaluate(el => { el.scrollTop = 0; });
    await press(preview);
    await press(header);
    await rows.first().waitFor({ state: 'hidden' });
    assert.equal(await header.getAttribute('aria-expanded'), 'false');
    await shot('collapsed');
    await press(header);
    await check(first, second);

    const list = page.locator('[aria-live="polite"]').filter({ has: history });
    await list.evaluate(el => { el.scrollTop = 0; });
    const latest = page.getByRole('button', { name: 'К последнему сообщению' });
    await latest.waitFor();
    queue(first, { ...report, delivering: true }, second);
    await card.getByText('Передаётся…').waitFor();
    message({ kind: 'report', text: report.reportText, report: specialist, queueId: report.id });
    await card.getByText('Передаётся…').waitFor({ state: 'detached' });
    assert.equal(await card.count(), 1);
    assert.equal(await send(card).count(), 0);
    queue(first, second);
    const link = history.getByRole('button', { name: sessions[1].name });
    await link.waitFor();
    await check(first, second);
    assert.equal(await list.evaluate(el => el.scrollTop), 0);
    const position = await header.boundingBox();
    assert.ok(position.y >= 0 && position.y + position.height <= page.viewportSize().height);
    await shot('scrolled');
    stage = 'К последнему сообщению';
    await press(latest);
    await latest.waitFor({ state: 'hidden' });
    stage = 'Переход к Specialist';
    await list.evaluate(el => window.saveScroll(el));
    await press(link);
    await rows.filter({ hasText: other.text }).waitFor();
    await page.evaluate(() => window.lateScroll());
    await check(urgent, other);
    await shot('specialist');
    const incoming = { ...pendingReport(73, 'Повторный отчёт'), mode:'steer' };
    stage = 'Возврат в основной чат';
    await page.goBack();
    await rows.filter({ hasText: second.text }).waitFor();
    await check(first, second);
    stage = 'Входящий отчёт';
    queue(first, incoming, second);
    const incomingCard = history.filter({ hasText: 'Повторный отчёт' });
    await incomingCard.waitFor();
    assert.doesNotMatch(await incomingCard.innerText(), /\[report #2/);
    assert.doesNotMatch(await panel.innerText(), /Повторный отчёт/);
    await incomingCard.getByRole('button', { name: sessions[1].name }).waitFor();
    await check(first, second);
    await shot('incoming');

    if (width === 320) {
      await page.locator('#message').focus();
      await page.evaluate(() => {
        Object.defineProperty(visualViewport, 'height', { configurable: true, value: 360 });
        visualViewport.dispatchEvent(new Event('resize'));
      });
      await page.waitForFunction(() => document.querySelector('#message').getBoundingClientRect().bottom <= visualViewport.height);
      const box = await panel.boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= 361, JSON.stringify(box));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await shot('keyboard');
      await page.evaluate(() => {
        delete visualViewport.height;
        visualViewport.dispatchEvent(new Event('resize'));
        document.activeElement.blur();
      });
    }

    stage = 'Отправка второго сообщения';
    assert.deepEqual(sent, []);
    const [[cmd]] = await Promise.all([
      once(commands, 'send', { signal: AbortSignal.timeout(5000) }),
      press(send(rows.nth(1))),
    ]);
    assert.deepEqual([cmd.type, cmd.id, cmd.messageId], ['sendQueued', 1, second.id]);
    queue(first, incoming);
    await rows.nth(1).waitFor({ state: 'detached' });
    await check(first);
    message({ kind: 'user', text: second.text, images: [] });
    const delivered = history.filter({ hasText: second.text });
    await delivered.waitFor();
    assert.equal(await page.getByText(second.text, { exact: true }).count(), 1);
    await shot('delivered');

    const offline = pending(109, 'Добавлено без связи');
    stage = 'Переподключение';
    await socket.close();
    main.queue.push(offline, report);
    await rows.filter({ hasText: offline.text }).waitFor();
    await check(first, offline);
    assert.equal(await card.count(), 1);
    assert.equal(await send(card).count(), 0);
    assert.equal(await delivered.count(), 1);
    assert.equal(await page.getByText(second.text, { exact: true }).count(), 1);
    assert.equal(sent.length, 1);
    await shot('reconnected');
    queue(incoming);
    await panel.waitFor({ state: 'hidden' });
    await incomingCard.waitFor();
    assert.doesNotMatch(await incomingCard.innerText(), /\[report #2/);
    await shot('report-only');
    stage = 'Отправка ожидающего отчёта';
    emit({ type: 'sessions', sessions: sessions.map(s => ({ ...s, status: 'interrupted' })) });
    const [[retry]] = await Promise.all([
      once(commands, 'send', { signal: AbortSignal.timeout(5000) }),
      press(send(incomingCard)),
    ]);
    assert.deepEqual([retry.type, retry.id, retry.messageId], ['sendQueued', 1, incoming.id]);
    queue({ ...incoming, urgent: true });
    await send(incomingCard).waitFor({state:"visible"});
    emit({type:"sessions", sessions});
    await send(incomingCard).waitFor({ state: 'detached' });
    const flight = pendingReport(74, '[report #9 codex /nested] Отчёт в доставке');
    queue({ ...flight, mode:"steer", delivering: true });
    const inFlight = history.filter({ hasText: 'Отчёт в доставке' });
    await inFlight.waitFor();
    assert.equal(await send(inFlight).count(), 0);
    assert.ok((await inFlight.innerText()).includes(flight.reportText));
    message({ kind: 'cancelled', queueId: flight.id, report: specialist, text: flight.text,
      reportText: flight.reportText, images: [] });
    await history.filter({ hasText: 'Отправка отменена' }).waitFor();
    assert.equal(await inFlight.count(), 1);
    assert.ok(!(await inFlight.innerText()).includes('[report #2 codex /tmp]'));
    queue();
    message({ kind: 'report', report: specialist, text: 'Повторный отчёт' });
    await history.filter({ hasText: 'Повторный отчёт' }).waitFor();
    assert.equal(await send(history).count(), 0);
    assert.equal(await delivered.count(), 1);
    stage = 'Режимы доставки во время хода';
    const steer = { ...pending(81, 'Уточнение'), mode: 'steer', delivering: false };
    const follow = { ...steer, id: 82, mode: 'follow_up' };
    const interrupt = { ...pending(83, 'Смена задачи'), mode: 'interrupt', delivering: false };
    queue(steer, follow, interrupt);
    await rows.nth(0).getByText('Ждёт ближайшего шага').waitFor();
    await rows.nth(1).getByText('Ждёт окончания хода').waitFor();
    assert.equal(await send(rows.nth(1)).count(), 0);
    await rows.nth(2).getByText('Ждёт прерывания хода').waitFor();
    assert.equal(await send(rows.first()).count(), 0);
    assert.equal(await send(rows).count(), 0);
    await shot('modes');
    queue({ ...steer, delivering: true }, follow, interrupt);
    await rows.first().getByText('Передаётся…').waitFor();
    message({ kind: 'user', text: steer.text, queueId: steer.id });
    await rows.first().getByText('Ждёт окончания хода').waitFor();
    assert.equal(await rows.filter({ hasText: steer.text }).count(), 1);
    assert.equal(await history.filter({ hasText: steer.text }).count(), 1);
    stage = 'Ручное восстановление после исчерпания попыток';
    const stopped = { type: 'sessions', sessions: sessions.map(s => ({ ...s, status: 'interrupted' })) };
    const recovery = { ...pendingReport(84, 'Итог проверки'), mode: 'steer', delivering: false };
    const recoveryCard = history.filter({ hasText: recovery.reportText });
    const retryButtons = rows.getByRole('button', { name: 'Повторить отправку' });
    queue({ ...recovery, retrying: true }, { ...follow, delivering: true }, { ...interrupt, retrying: true });
    emit(stopped);
    await recoveryCard.getByText('Автоматический повтор…').waitFor();
    await rows.last().getByText('Автоматический повтор…').waitFor();
    assert.equal(await send(recoveryCard).count(), 0);
    assert.equal(await retryButtons.count(), 0);
    const nextSteer = { ...steer, id: 85 };
    queue(recovery, nextSteer, follow, interrupt);
    await retryButtons.nth(2).waitFor();
    await send(recoveryCard).waitFor();

    stage = 'Ход возобновился до перерисовки кнопок';
    await page.evaluate(sessions => {
      window.chatSocket.onmessage({ data: JSON.stringify({ type: 'sessions', sessions }) });
      for (const button of document.querySelectorAll('button')) {
        if (['Повторить отправку', 'Отправить сейчас'].includes(button.textContent.trim())) button.click();
      }
    }, sessions);
    await recoveryCard.getByText('Ждёт ближайшего шага').waitFor();
    assert.equal(await send(recoveryCard).count(), 0);
    assert.equal(await retryButtons.count(), 0);
    assert.equal(await send(rows).count(), 0);
    emit(stopped);
    for (const [button, item] of [[send(recoveryCard), recovery], [retryButtons.nth(0), nextSteer],
      [retryButtons.nth(1), follow], [retryButtons.nth(2), interrupt]]) {
      const [[cmd]] = await Promise.all([
        once(commands, 'send', { signal: AbortSignal.timeout(5000) }),
        press(button),
      ]);
      assert.deepEqual([cmd.type, cmd.id, cmd.messageId], ['sendQueued', 1, item.id]);
    }
    assert.deepEqual(sent.map(cmd => cmd.messageId), [second.id, incoming.id, recovery.id, nextSteer.id, follow.id, interrupt.id]);
    stage = 'Сбой при смене чата';
    queue(follow);
    rejection = 'Не удалось записать сообщение';
    await press(retryButtons.first());
    await rows.getByText(rejection).waitFor();
    await press(link.first());
    await rows.filter({ hasText: other.text }).waitFor();
    assert.equal(await rows.getByText(rejection).count(), 0);
    await page.goBack();
    await rows.getByText(rejection).waitFor();
    const attempts = sent.length;
    rejection = null;
    await press(retryButtons.first());
    await rows.getByRole('alert').waitFor({state:'detached'});
    assert.equal(sent.length, attempts + 1);
    assert.equal(sent.at(-1).messageId, follow.id);
    stage = "Прерывание отправляет видимый текст до blur";
    emit({type:"sessions", sessions});
    await page.locator("#message").fill("Локальный текст");
    await page.waitForTimeout(650);
    emit({type:"draftChanged", sessionId:1, text:"Удалённый текст", draftId:"B", revision:5});
    page.once("dialog", dialog => dialog.accept());
    const [[immediate]] = await Promise.all([once(commands, "send", {signal:AbortSignal.timeout(5000)}),
      press(page.getByRole("button", {name:"Прервать и отправить"}))]);
    assert.equal(immediate.text, "Локальный текст");
    assert.deepEqual(errors, []);
    console.log(width, 'OK');
  } catch (error) {
    await shot('failure');
    console.error(width, errors, error);
    process.exitCode = 1;
  } finally {
    await page.close();
  }
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium' });
  try {
    await Promise.all([1280, 390, 320].map(width => scenario(browser, width)));
  } finally {
    await browser.close();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
