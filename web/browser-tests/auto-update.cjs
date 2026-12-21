const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require('playwright-core');

const [, , distA, distB, shots] = process.argv;
assert(distA && distB && shots, 'node browser-tests/auto-update.cjs distA distB shots');
fs.mkdirSync(shots, { recursive: true });

function build(dir) {
  const { version } = JSON.parse(fs.readFileSync(path.join(dir, 'build-version.json')));
  assert.match(version, /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const entry = html.match(/<script[^>]+src="(\/assets\/[^"]+\.js)"/)?.[1];
  assert(entry, dir);
  fs.accessSync(path.join(dir, entry));
  return { dir, version, entry };
}

const a = build(distA), b = build(distB);
assert.notEqual(a.version, b.version);
assert.notEqual(a.entry, b.entry);
const mime = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2',
};

function site() {
  const state = { live: a, fail: false, failures: 0, polls: [] };
  state.server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    res.setHeader('Cache-Control', 'no-store');
    if (pathname === '/apps') return res.writeHead(200, {'Content-Type':'application/json'}).end('[]');
    if (pathname === '/build-version.json') state.polls.push(performance.now());
    if (state.fail && pathname === b.entry) {
      state.failures++;
      return res.writeHead(503).end();
    }
    const file = path.join(state.live.dir, pathname === '/' ? 'index.html' : pathname);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return res.writeHead(404).end();
    res.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream');
    res.end(fs.readFileSync(file));
  });
  return state;
}

const sessions = [
  { id: 1, secretary: true, name: 'Основной' },
  { id: 2, parent_id: 1, name: 'Архитектор', folder: '/tmp/demo' },
].map(s => ({ ...s, harness: 'codex', status: 'idle', model: 'test' }));
const messages = Array.from({length: 48}, (_, i) => ({
  kind: 'agent', cursor: i + 1, images: [],
  text: 'Этап ' + (i + 1) + '. Обсудим макет и проверим, как выглядит история переписки на экране.',
}));

async function host(page) {
  const drafts = new Map();
  const state = { pending: null };
  await page.routeWebSocket('**/*', ws => {
    state.socket = ws;
    ws.onMessage(data => {
      const { type, id, requestId, text } = JSON.parse(data);
      const reply = body => ws.send(JSON.stringify({ type: 'reply', requestId, ...body }));
      if (type === 'draftSave') {
        state.pending = { id, text, ack() {
          drafts.set(id, text);
          state.pending = null;
          reply({});
        }};
      } else if (type === 'draft') reply({ text: drafts.get(id) || '' });
      else if (type === 'read') reply({ messages: id === 2 ? messages : [], queue: [], hasMore: false });
      else reply({ notes: [], commands: [] });
    });
    ws.send(JSON.stringify({type:'hello'}));
    ws.send(JSON.stringify({ type: 'sessions', sessions }));
  });
  return state;
}

async function until(condition, message, timeout = 12000) {
  const end = performance.now() + timeout;
  while (!condition()) {
    assert(performance.now() < end, message);
    await delay(50);
  }
}

async function watchUpdates(page, errors) {
  page.on('dialog', async dialog => {
    errors.push(dialog.type() + ': ' + dialog.message());
    await dialog.dismiss();
  });
  await page.exposeFunction('reportUpdateNotice', text => errors.push(text));
  await page.addInitScript(() => {
    const notice = /обновл|обнови|нов[а-я]+\s+верси|перезагруз|new version|update available|reload/i;
    const seen = new Set();
    function inspect(text) {
      const match = text?.match(notice);
      if (!match || seen.has(match[0])) return;
      seen.add(match[0]);
      window.reportUpdateNotice(text.slice(Math.max(0, match.index - 20), match.index + 100));
    }
    const observer = new MutationObserver(records => {
      inspect(document.body?.innerText);
      for (const record of records) {
        inspect(record.oldValue);
        if (record.type === 'attributes') inspect(record.target.getAttribute(record.attributeName));
        for (const node of record.addedNodes) {
          if (node.nodeType === Node.TEXT_NODE) inspect(node.data);
          if (node instanceof HTMLElement && !node.matches('script, style, head, template')) {
            inspect(node.innerText);
            inspect(node.getAttribute('aria-label'));
          }
        }
      }
    });
    observer.observe(document, {
      subtree: true, childList: true, characterDataOldValue: true,
      attributeOldValue: true, attributeFilter: ['aria-label', 'title'],
    });
  });
}

async function reconnect(page, ws, output) {
  const header = page.locator('header');
  const online = header.getByRole('status', {name: 'Связь с Host установлена'});
  const offline = header.getByRole('status', {name: 'Нет связи с Host'});
  await online.waitFor();
  const first = ws.socket;
  await first.close({code: 1001, reason: 'offline'});
  await offline.waitFor();
  assert.match(await offline.innerText(), /Нет связи/);
  await page.screenshot({path: output('-offline.png')});
  await online.waitFor();
  assert.notEqual(ws.socket, first);
  assert.doesNotMatch(await header.innerText(), /Нет связи/);
  await page.screenshot({path: output('-online.png')});
}

async function observeNavigation(page, cancel) {
  const events = [];
  await page.exposeFunction('reportNavigation', event => events.push(event));
  await page.evaluate(cancel => {
    // location.replace also fires navigate. Record which API initiated the event.
    let history;
    const navigate = navigation.navigate;
    navigation.navigate = function (url, options) {
      history = options?.history;
      return navigate.call(this, url, options);
    };
    navigation.addEventListener('navigate', event => {
      const version = new URL(event.destination.url).searchParams.get('update');
      if (!version) return;
      if (cancel) event.preventDefault();
      window.reportNavigation({
        version, history, type: event.navigationType, cancelled: event.defaultPrevented,
        locked: document.getElementById('app').inert,
      });
    });
  }, cancel);
  return events;
}

async function scenario(browser, touch, mode) {
  const failure = mode === 'retry';
  const cancel = mode === 'cancel';
  const viewport = touch ? {width: 360, height: 740} : {width: 1280, height: 800};
  const name = (touch ? 'touch' : 'desktop') + '-' + mode;
  const output = suffix => path.join(shots, name + suffix);
  const context = await browser.newContext({
    viewport, hasTouch: touch, isMobile: touch, recordVideo: { dir: shots, size: viewport },
  });
  const page = await context.newPage();
  const video = page.video();
  const state = site();
  const errors = [], documents = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', req => {
    if (req.isNavigationRequest() && req.frame() === page.mainFrame()) documents.push(new URL(req.url()));
  });
  page.setDefaultTimeout(10000);
  const editor = page.locator('#message');
  const press = locator => touch ? locator.tap() : locator.click();
  const version = () => page.evaluate(() => document.querySelector('meta[name="secretary-build"]')?.content);
  const anchor = page.locator('[data-message]').filter({hasText: 'Этап 18.'});
  const offset = () => anchor.evaluate(el =>
    el.getBoundingClientRect().top - el.closest('[aria-live="polite"]').getBoundingClientRect().top);
  const stillA = async () => {
    assert.equal(documents.length, 1, name + ' — преждевременный переход');
    assert.equal(await version(), a.version, name + ' — meta secretary-build в A');
    assert(await anchor.isVisible());
  };
  async function blocked() {
    const count = state.polls.length;
    await until(() => state.polls.length >= count + 2, name + ' — нет повторной проверки версии');
    await stillA();
  }

  try {
    state.server.listen(0, '127.0.0.1');
    await once(state.server, 'listening');
    await watchUpdates(page, errors);
    const ws = await host(page);
    await page.goto('http://localhost:' + state.server.address().port);
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
    if (mode === 'ws') {
      await reconnect(page, ws, output);
      assert.equal(documents.length, 1);
      assert.deepEqual(errors, []);
      console.log(name, 'Связь восстановлена');
      return;
    }
    await press(page.getByRole('button', { name: 'Список сессий' }));
    await press(page.getByText('Архитектор', { exact: true }));
    await anchor.waitFor();
    await stillA();
    const events = await observeNavigation(page, cancel);
    const historyLength = await page.evaluate(() => history.length);
    const draft = 'Сверить размеры макета';
    if (mode === 'draft') {
      await press(editor);
      await editor.fill(draft);
      await until(() => ws.pending, name + ' — нет draftSave');
      assert.equal(ws.pending.id, 2);
      assert.equal(ws.pending.text, draft);
      await editor.blur();
    }
    await anchor.evaluate(el => el.scrollIntoView({block: 'center'}));
    assert(await anchor.evaluate(el => {
      const list = el.closest('[aria-live="polite"]');
      return list.scrollTop > 0 && list.scrollHeight - list.scrollTop > 2 * list.clientHeight;
    }));
    const before = await offset();
    assert(before > 0 && before < viewport.height * 0.7);
    await page.screenshot({path: output('-A.png')});
    await until(() => state.polls.length >= 3, name + ' — нет периодических запросов');
    const interval = state.polls.at(-1) - state.polls.at(-2);
    assert(Math.abs(interval - 5000) < 750, name + ' — интервал ' + interval);
    state.fail = failure;
    state.live = b;
    if (failure) {
      await until(() => state.failures, name + ' — нет запроса актива B');
      await blocked();
      await page.screenshot({path: output('-503.png')});
      state.fail = false;
    } else if (mode === 'draft') {
      assert(!await editor.evaluate(el => el === document.activeElement));
      await blocked();
      await editor.evaluate(el => el.focus({preventScroll: true}));
      ws.pending.ack();
      await blocked();
      assert(await editor.evaluate(el => el === document.activeElement));
      await editor.blur();
    }
    await until(() => events.length, name + ' — нет события navigate');
    assert.deepEqual(events, [{
      version: b.version, history: 'replace', type: 'replace', cancelled: cancel, locked: true,
    }]);
    console.log(name, 'navigation.navigate', events[0]);
    if (cancel) {
      await page.waitForFunction(() => !document.getElementById('app').inert, null, {timeout: 2000});
      await stillA();
      await press(editor);
      await editor.fill(draft);
      await until(() => ws.pending, name + ' — редактор заблокирован после отмены');
      assert.equal(ws.pending.text, draft);
      ws.pending.ack();
      await page.screenshot({path: output('-cancelled.png')});
      assert.deepEqual(errors, []);
      return;
    }
    await until(() => documents.length > 1, name + ' — нет автоматического перехода');
    assert.equal(documents[1].searchParams.get('update'), b.version);
    await page.locator('meta[name="secretary-build"][content="' + b.version + '"]').waitFor({state:'attached'});
    await anchor.waitFor();
    if (!failure) await page.waitForFunction(text => document.querySelector('#message')?.value === text, draft);
    const count = state.polls.length;
    await until(() => state.polls.length > count, name + ' — B не проверяет версию');
    await page.screenshot({path: output('-B.png')});
    assert.equal(await version(), b.version);
    assert(await page.evaluate(() => !document.getElementById('app').inert));
    assert(await page.evaluate(() => !!navigator.serviceWorker.controller));
    if (!failure) assert.equal(await editor.inputValue(), draft);
    assert.equal(new URL(page.url()).searchParams.get('session'), '2');
    assert.equal(await page.evaluate(() => history.length), historyLength);
    assert.equal(documents.length, 2);
    const after = await offset();
    assert(Math.abs(before - after) <= 2, name + ' — якорь ' + before + ' → ' + after);
    assert.deepEqual(errors, []);
    console.log(name, { interval, before, after, failures: state.failures });
  } catch (error) {
    if (errors.length) console.error(name, errors);
    throw error;
  } finally {
    state.server.close();
    state.server.closeAllConnections();
    await context.close();
    execFileSync('ffmpeg', ['-loglevel','error','-y','-i',await video.path(),'-an',
      '-c:v','libx264','-pix_fmt','yuv420p','-movflags','+faststart',output('.mp4')]);
    await video.delete();
  }
}

async function main() {
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
    args: ['--host-resolver-rules=MAP localhost 127.0.0.1, MAP * ~NOTFOUND']});
  try {
    const tests = [false, true].flatMap(touch => ['draft', 'retry', 'cancel', 'ws'].map(mode => scenario(browser, touch, mode)));
    const results = await Promise.allSettled(tests);
    for (const result of results) if (result.status === 'rejected') {
      console.error(result.reason);
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
