// Linux, isolated network namespace, built web/dist. Run node web/browser-tests/speed.cjs from repo root.
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const home = fs.mkdtempSync('/tmp/burst-');
fs.symlinkSync(__dirname + '/fixtures/burst.py', home + '/claude');
const url = 'http://127.0.0.1:38001';
if (process.argv[2] === 'traffic') {
  fs.mkdirSync(home + '/.secretary');
  execFileSync(
    'bun',
    [
      '-e',
      `
 import {openDatabase} from './server/database'
 const db=openDatabase(process.env.HOME+'/.secretary/secretary.sqlite')
 db.transaction(()=>{
 for(let i=1;i<=32;i++) {
 db.run("INSERT INTO sessions(id,parent_id,harness,model,folder,status,name) VALUES(?,?,'claude','opus','/tmp','idle',?)",[i,i<=2?null:2,'Тред '+i])
 if(i===3||i===4)for(let j=1;j<=120;j++)db.run("INSERT INTO events VALUES(?,?,'2026-01-01')",[i,JSON.stringify({type:'user',message:{content:'Тред '+i+' запись '+j+' '+'план '.repeat(100)}})])
 }
 })()
 `,
    ],
    { env: { ...process.env, HOME: home } },
  );
}
const host = spawn(execFileSync('which', ['bun'], { encoding: 'utf8' }).trim(), ['server/index.ts'], {
  stdio: ['ignore', 'pipe', 'inherit'],
  env: {
    HOME: home,
    PATH: home,
    SECRETARY_PORT: '38001',
    SECRETARY_MCP_PORT: '38002',
    SECRETARY_PREVIEW_PORT: '38003',
    SECRETARY_HARNESSES: 'claude',
  },
});
const started = new Promise((resolve, reject) => {
  host.once('exit', () => reject(Error('Host exited before serving')));
  host.stdout.on('data', (data) => {
    if (data.toString().includes('Secretary: ' + url)) resolve();
  });
});
const sql = (query, db = 'secretary') =>
  execFileSync('sqlite3', [home + '/.secretary/' + db + '.sqlite', query], { encoding: 'utf8' }).trim();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function checkUI(browser, token) {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    serviceWorkers: 'block',
    isMobile: true,
    hasTouch: true,
  });
  page.setDefaultTimeout(5000);
  await page.context().addCookies([{ url, name: 'secretary', value: token }]);
  await page.addInitScript(() => {
    const WS = WebSocket;
    window.WebSocket = class extends WS {
      constructor(...args) {
        super(...args);
        window.ws = this;
      }
      send(data) {
        const m = JSON.parse(data);
        if (m.type === 'visibility' && window.rejectNext) {
          window.rejectNext = false;
          return setTimeout(
            () =>
              this.dispatchEvent(
                new MessageEvent('message', {
                  data: JSON.stringify({
                    type: 'error',
                    requestId: m.requestId,
                    message: 'Список изменился. Попробуйте ещё раз.',
                  }),
                }),
              ),
            500,
          );
        }
        if (['send', 'visibility', 'todo'].includes(m.type) || (m.type === 'notes' && window.delayNotes))
          return setTimeout(() => {
            if (this.readyState === 1) super.send(data);
          }, 650);
        super.send(data);
      }
    };
  });
  const command = (data) =>
    page.evaluate(
      (data) =>
        new Promise((resolve, reject) => {
          const requestId = crypto.randomUUID();
          const listener = (e) => {
            const m = JSON.parse(e.data);
            if (m.requestId !== requestId) return;
            ws.removeEventListener('message', listener);
            if (m.type === 'reply') resolve(m);
            else reject(new Error(m.message));
          };
          ws.addEventListener('message', listener);
          ws.send(JSON.stringify({ ...data, requestId }));
        }),
      data,
    );
  const shot = (name) => page.screenshot({ path: 'proof/' + name + '.png' });
  await page.goto(url);
  await page.locator('#message').waitFor();
  const { id } = await command({ type: 'create', harness: 'claude', model: 'opus', folder: '/tmp' });
  await command({ type: 'rename', id, name: 'Дизайн приложения' });
  const button = (name) => page.getByRole('button', { name });
  await button('Список сессий').click();
  const hide = button(/Скрыть сессию Дизайн/);
  await hide.waitFor();
  await delay(250);
  await shot('01-open');
  await hide.click();
  await page.getByText('Сохраняем…', { exact: true }).first().waitFor({ timeout: 400 });
  await shot('02-hide');
  await page.getByText('Сохраняем…', { exact: true }).first().waitFor({ state: 'hidden' });
  await button(/Скрытые/).click();
  await shot('03-hidden');
  await page.evaluate(() => (window.rejectNext = true));
  const restore = button(/Вернуть сессию Дизайн/);
  await restore.click();
  await page.getByText('Список изменился.', { exact: false }).waitFor();
  await shot('04-rollback');
  await restore.click();
  await hide.waitFor();
  await delay(750);
  await page.reload();
  await button('Список сессий').click();
  await hide.waitFor();
  await page.locator('aside').getByRole('button', { name: 'Закрыть', exact: true }).click();
  await delay(300);
  const peer = await browser.newPage({ serviceWorkers: 'block' });
  await peer.context().addCookies([{ url, name: 'secretary', value: token }]);
  await peer.goto(url);
  await peer.locator('#message').waitFor();
  const noteId = require('node:crypto').randomUUID();
  await command({ type: 'noteSave', id: 1, noteId, title: 'Чек-лист', text: 'Зонт' });
  await button('Заметки: 1').click();
  await page.getByText('Чек-лист').waitFor();
  await page.getByRole('region', { name: 'Заметки' }).getByRole('button', { name: 'Закрыть', exact: true }).click();
  await peer.getByRole('button', { name: 'Заметки: 1' }).click();
  await peer.getByRole('button', { name: 'Удалить заметку' }).click();
  await page.getByRole('button', { name: 'Заметки: 0' }).waitFor();
  await page.evaluate(() => (window.delayNotes = true));
  await button('Заметки: 0').click();
  await page.getByText('Обновляем заметки…').waitFor();
  assert.equal(await page.getByText('Чек-лист').count(), 0);
  await page.getByText('Обновляем заметки…').waitFor({ state: 'hidden' });
  assert.equal(await page.getByText('Чек-лист').count(), 0);
  await page.getByRole('region', { name: 'Заметки' }).getByRole('button', { name: 'Закрыть', exact: true }).click();
  await peer.close();
  const send = async (text) => {
    await page.locator('#message').fill(text);
    await button(/^Отправить$/).tap();
    await page.getByText(text, { exact: true }).first().waitFor({ timeout: 450 });
  };
  await send('Составь план поездки');
  await shot('05-pending');
  await page.getByText('OK-Составь план поездки', { exact: true }).waitFor();
  await page.context().setOffline(true);
  await page.evaluate(() => ws.close());
  await page.getByText('Нет связи', { exact: true }).first().waitFor();
  await send('Добавь прогулку');
  await shot('06-offline');
  await page.context().setOffline(false);
  await page.getByText('OK-Добавь прогулку', { exact: true }).waitFor();
  await shot('07-reconnected');
  assert.equal(await page.getByText('Добавь прогулку', { exact: true }).count(), 1);
  await page.close();
}

async function traffic(browser, token) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  await page.context().addCookies([{ url, name: 'secretary', value: token }]);
  await page.addInitScript(() => {
    window.stats = [];
    const WS = WebSocket;
    window.WebSocket = class extends WS {
      constructor(...args) {
        super(...args);
        window.ws = this;
      }
      set onmessage(f) {
        super.onmessage = (e) =>
          setTimeout(() => {
            const m = JSON.parse(e.data);
            if (m.type === 'queue' && m.items.some((item) => item.clientMessageId === window.sentId))
              window.accepted = Math.round(performance.now() - begin);
            stats.push([m.type, new TextEncoder().encode(e.data).length]);
            if (m.type === 'reply' && m.requestId === window.lost) {
              window.drops++;
              return;
            }
            f(e);
            if (m.type === 'reply' && m.requestId === window.read)
              requestAnimationFrame(() => (window.loaded = performance.now()));
          }, 80);
      }
      send(raw) {
        const m = JSON.parse(raw);
        stats.push(['>' + m.type, new TextEncoder().encode(raw).length]);
        if (m.type === 'read') window.read = m.requestId;
        if (m.type === window.drop) {
          window.lost = m.requestId;
          window.drop = null;
        }
        setTimeout(() => {
          if (['send', 'visibility'].includes(m.type)) window.sent = true;
          if (m.type === 'send') window.sentId = m.clientMessageId;
          if (this.readyState === 1) super.send(raw);
        }, 80);
      }
    };
    window.drops = 0;
  });
  page.setDefaultTimeout(6000);
  page.on('pageerror', (err) => console.error(err.message));
  await page.goto(url);
  await page.waitForFunction(() => window.loaded);
  await delay(500);
  const start = () =>
    page.evaluate(() => {
      stats.length = 0;
      window.accepted = undefined;
      window.sent = false;
      window.loaded = 0;
      window.begin = performance.now();
    });
  const result = async (mode, ms) => {
    await delay(250);
    console.log(
      JSON.stringify({
        mode,
        ms,
        ...(await page.evaluate(() => ({
          accepted: window.accepted,
          saving: document.body.textContent.includes('Сохраняем…'),
          n: stats.length,
          b: stats.reduce((n, f) => n + f[1], 0),
          frames: stats.map((f) => f[0]),
        }))),
      }),
    );
  };
  const first = new Set();
  const go = async (id) => {
    await start();
    await page.evaluate((id) => {
      history.pushState(null, '', '/?session=' + id);
      dispatchEvent(new PopStateEvent('popstate'));
    }, id);
    await page.waitForFunction(
      (id) => window.loaded && document.body.textContent.includes('Тред ' + id + ' запись 120 '),
      id,
    );
    const ms = await page.evaluate(() => Math.round(performance.now() - begin));
    await result(first.has(id) ? 'worker' : 'long', ms);
    first.add(id);
  };
  const cdp = await page.context().newCDPSession(page);
  const sleep = async (i) => {
    await page.context().setOffline(true);
    await page.evaluate(() => ws.close());
    await page.getByText('Нет связи', { exact: true }).first().waitFor();
    await start();
    await cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
    sql(
      "INSERT INTO events VALUES(3,'" +
        JSON.stringify({ type: 'user', message: { content: 'После сна ' + i } }) +
        "','2026-01-01')",
    );
    const wake = performance.now();
    await page.context().setOffline(false);
    await cdp.send('Page.setWebLifecycleState', { state: 'active' });
    await page.waitForFunction((i) => window.loaded && document.body.textContent.includes('После сна ' + i), i);
    await result('resume', Math.round(performance.now() - wake));
  };
  for (let i = 0; i < Number(process.argv[3] || 20); i++) {
    await go(3);
    if (i + 1 < Number(process.argv[3] || 20)) {
      await page.goto(url);
      await page.waitForFunction(() => window.loaded);
      await delay(250);
      first.clear();
    }
  }
  await go(4);
  for (let i = 0; i < Number(process.argv[3] || 20); i++) {
    await go(3);
    await sleep(i);
    await go(4);
  }
  await page.goto(url);
  await page.locator('#message').waitFor();
  await delay(500);
  for (let i = 0; i < Number(process.argv[3] || 20); i++) {
    const text = 'Тест ' + i;
    await page.locator('#message').fill(text);
    await start();
    const ms = await page.evaluate(
      async ({ text, i }) => {
        if (i === 0) window.drop = 'send';
        window.begin = performance.now();
        document.querySelector('[aria-label="Отправить"]').click();
        await new Promise((resolve, reject) => {
          function poll() {
            if (window.sent || performance.now() - begin > 1000) return reject(Error('UI missed local frame'));
            if ([...document.querySelectorAll('[data-message]')].some((n) => n.textContent.includes(text))) resolve();
            else requestAnimationFrame(poll);
          }
          requestAnimationFrame(poll);
        });
        return Math.round(performance.now() - begin);
      },
      { text, i },
    );
    await page.getByText('OK-' + text, { exact: true }).waitFor();
    await result('send', ms);
  }
  await page.getByRole('button', { name: 'Список сессий' }).click();
  await delay(250);
  for (let left = Number(process.argv[3] || 20); left > 0; left--) {
    await start();
    const hide = await page.evaluate(async (last) => {
      if (last) window.drop = 'visibility';
      const b = document.querySelector('[aria-label^="Скрыть сессию Тред 2 "]');
      const t = performance.now();
      b.click();
      await new Promise((resolve, reject) => {
        function poll() {
          if (window.sent || performance.now() - begin > 1000) return reject(Error('UI missed local frame'));
          if (!b.isConnected) resolve();
          else requestAnimationFrame(poll);
        }
        requestAnimationFrame(poll);
      });
      return Math.round(performance.now() - t);
    }, left === 1);
    await result('hide', hide);
    if (left > 1) {
      await page.evaluate(() =>
        ws.send(JSON.stringify({ type: 'visibility', id: 2, hidden: false, requestId: crypto.randomUUID() })),
      );
      await page.getByRole('button', { name: /Скрыть сессию Тред 2 / }).waitFor();
      await delay(50);
    }
  }
  if (process.argv[4] !== 'baseline')
    await page.getByText('Сохраняем…', { exact: true }).first().waitFor({ state: 'hidden', timeout: 1000 });
  assert.equal(await page.evaluate(() => drops), 2);
  assert.equal(sql('select hidden from sessions where id=2'), '1');
  assert.equal(
    sql("select count(*) from events where session_id=1 and json_extract(json,'$.type')='user'"),
    String(Number(process.argv[3] || 20)),
  );
  await page.close();
}
async function run(browser) {
  await started;
  const token = require('node:crypto').randomBytes(32).toString('hex');
  sql("insert into devices values ('" + createHash('sha256').update(token).digest('hex') + "')", 'auth');
  if (process.argv[2] === 'traffic') return traffic(browser, token);
  if (process.argv[2] === 'ui') return checkUI(browser, token);
  for (let j = 1; j <= 16; j++) {
    const event = JSON.stringify({ type: 'user', message: { content: 'Пример ' + j + ' ' + 'план '.repeat(60) } });
    sql(
      "INSERT INTO events VALUES(1,'" +
        event +
        "','2026-01-01');INSERT INTO notes VALUES('n" +
        j +
        "',1,'" +
        'проект '.repeat(180) +
        "','2026-01-01','Заметка')",
    );
  }
  for (let i = 0; i < Number(process.argv[2] || 20); i++) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    await page.context().addCookies([{ url, name: 'secretary', value: token }]);
    // CDP throttles HTTP. Delay WS delivery separately in each direction.
    const c = await page.context().newCDPSession(page);
    await c.send('Network.enable');
    await c.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 160,
      downloadThroughput: 900000,
      uploadThroughput: 300000,
    });
    await page.addInitScript(() => {
      const WS = WebSocket;
      window.WebSocket = class extends WS {
        constructor(...args) {
          super(...args);
          window.ws = this;
          window.framesLog = [];
          window.historyReady = 0;
          this.addEventListener('message', (e) => {
            let m = JSON.parse(e.data);
            framesLog.push([m.type, new TextEncoder().encode(e.data).length, Math.round(performance.now())]);
          });
        }
        set onmessage(f) {
          super.onmessage = (e) =>
            setTimeout(() => {
              const msg = JSON.parse(e.data);
              if (msg.type === 'hello') window.hello = performance.now();
              f(e);
              if (msg.requestId && msg.requestId === window.lastRead)
                requestAnimationFrame(() => (window.historyReady = performance.now()));
            }, 80);
        }
        send(data) {
          if (JSON.parse(data).type === 'read') window.lastRead = JSON.parse(data).requestId;
          framesLog.push([
            '>' + JSON.parse(data).type,
            new TextEncoder().encode(data).length,
            Math.round(performance.now()),
          ]);
          setTimeout(() => {
            if (this.readyState === 1) super.send(data);
          }, 80);
        }
      };
    });
    page.on('pageerror', (e) => console.log(e.message));
    for (const mode of ['cold', 'warm', 'reconnect']) {
      if (mode === 'reconnect')
        await page.evaluate(() => {
          window.hello = 0;
          window.start = performance.now();
          ws.close();
        });
      else await page.goto(url);
      await page.waitForFunction(() => window.hello && document.querySelector('#message:not(:disabled)'), null, {
        timeout: 6000,
      });
      let ready = await page.evaluate(() => Math.round(performance.now() - (window.start || 0)));
      await page.waitForFunction(() => window.historyReady, null, { timeout: 5000 });
      await delay(200);
      console.log(
        JSON.stringify({
          mode,
          ready,
          ...(await page.evaluate(() => ({
            history: Math.round(historyReady - (window.start || 0)),
            n: framesLog.length,
            b: framesLog.reduce((a, f) => a + f[1], 0),
            http: performance.getEntriesByType('resource').reduce((a, r) => a + r.transferSize, 0),
          }))),
        }),
      );
      assert.equal(await page.getByText('Пример 16 ', { exact: false }).count(), 1);
    }
    await page.close();
  }
}
(async () => {
  let browser;
  try {
    browser = await chromium.launch({
      executablePath: '/usr/bin/chromium',
      args: ['--no-sandbox', '--disable-gpu'],
    });
    await run(browser);
  } finally {
    // The fixture uses an isolated, disposable home.
    host.kill();
    await browser?.close();
    fs.rmSync(home, { force: true, recursive: true });
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
