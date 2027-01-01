// Linux, isolated network namespace, built web/dist. Run node web/browser-tests/burst.cjs from repo root.
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const home = fs.mkdtempSync('/tmp/burst-');
fs.symlinkSync(__dirname + '/fixtures/burst.py', home + '/claude');
const url = 'http://127.0.0.1:38001';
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
const trace = () => (fs.existsSync(home + '/trace') ? fs.readFileSync(home + '/trace', 'utf8') : '');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(test) {
  for (let i = 0; i < 200; i++) {
    if (await test()) return;
    await delay(30);
  }
  throw Error('timeout ' + trace());
}
async function drafts(browser, desktop, token) {
  const phone = await browser.newPage({isMobile:true, hasTouch:true, viewport:{width:390,height:844}, serviceWorkers:'block'});
  await phone.context().addCookies([{url,name:'secretary',value:token}]);
  await phone.goto(url);
  const input = page => page.locator('#message');
  const value = (page,text) => page.waitForFunction(text => document.querySelector('#message')?.value === text, text, {timeout:8000});
  for (const [sender, reader, text] of [[desktop,phone,'desktop draft'],[phone,desktop,'mobile draft']]) {
    await value(reader,'');
    await input(reader).blur();
    await input(sender).fill(text);
    await value(reader,text);
    await input(reader).focus();
    if (sender === desktop) await input(sender).press('Enter');
    else await sender.getByRole('button',{name:'Отправить',exact:true}).tap();
    await value(reader,'');
    await value(sender,'');
    await sender.getByText('OK-' + text,{exact:true}).waitFor();
    await until(() => sql('select status from sessions where id=1') === 'idle');
    assert.equal(sql('select count(*) from drafts where session_id=1'), '0');
    await reader.reload();
    await value(reader,'');
    console.log(text, 'accepted, cleared on both clients');
  }
  await phone.close();
}

async function run(browser) {
  await started;
  const token = require('node:crypto').randomBytes(32).toString('hex');
  sql("insert into devices values ('" + createHash('sha256').update(token).digest('hex') + "')", 'auth');
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  await page.context().addCookies([{ url, name: 'secretary', value: token }]);
  page.on('pageerror', console.error);
  const sent = [],
    accepted = [];
  let queue = [];
  let dropAck = false;
  await page.routeWebSocket('**/ws', (client) => {
    const server = client.connectToServer();
    let lost;
    client.onMessage((raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === 'send' && dropAck) {
        lost = msg.requestId;
        dropAck = false;
      }
      server.send(raw);
    });
    server.onMessage((raw) => {
      const msg = JSON.parse(raw);
      // Simulate losing *both* durable receipt paths before disconnect.
      if (lost && msg.type === 'queue') return;
      if (lost && msg.type === 'reply' && msg.requestId === lost) {
        client.close();
        server.close();
      } else client.send(raw);
    });
  });
  page.on('websocket', (socket) => {
    socket.on('framesent', ({ payload }) => {
      const msg = JSON.parse(payload);
      if (msg.type === 'send') sent.push(msg);
    });
    socket.on('framereceived', ({ payload }) => {
      const msg = JSON.parse(payload);
      if (msg.type === 'queue') queue = msg.items;
      if (msg.type === 'message' && msg.message.kind === 'user') accepted.push(msg.message);
    });
  });
  await page.goto(url);
  const input = page.getByPlaceholder('Напишите сообщение');
  await input.waitFor();
  await drafts(browser, page, token);
  for (const experimental of [false, true]) {
    sql("insert or replace into owner_settings values ('experimentalMode'," + Number(experimental) + ')');
    for (const [stage, series] of [
      ['before', 'AB'],
      ['after', 'CD'],
      ['burst', 'EFGHI'],
      ['disconnect', 'JK'],
    ]) {
      const texts = [...series].map((x) => (experimental ? x + '2' : x));
      dropAck = stage === 'disconnect';
      const gate = home + '/' + (stage === 'after' ? 'after' : 'before');
      fs.writeFileSync(gate, '');
      fs.writeFileSync(home + '/trace', '');
      sent.length = accepted.length = 0;
      for (const text of texts) {
        await input.fill(text);
        if (stage === 'after') await page.locator('form:has(textarea) button:not([type])').last().click();
        else await input.press('Enter');
        if (text === texts[0] && stage !== 'burst') {
          await until(() => trace().includes('stdin ' + text));
          if (stage === 'after') await until(() => accepted.length === 1);
        }
      }
      await until(() => sent.length === texts.length + Number(stage === 'disconnect'));
      console.log({ experimental, stage, ws: sent.map((m) => [m.text, m.clientMessageId, m.immediate]) });
      if (stage === 'disconnect') {
        assert.equal(sent[0].clientMessageId, sent[1].clientMessageId);
        sent.shift();
      }
      assert.deepEqual(
        sent.map((m) => m.text),
        texts,
      );
      assert.ok(sent.every((m) => m.immediate === false && m.mode === 'steer'));
      const ids = sent.map((m) => m.clientMessageId);
      assert.equal(new Set(ids).size, texts.length);
      const pending = ids.slice(stage === 'after' ? 1 : 0);
      await until(() => queue.length === pending.length);
      assert.deepEqual(
        queue.map((m) => m.clientMessageId),
        pending,
      );
      await until(() => trace().includes('stdin ' + texts[0]));
      assert.equal(trace().trim(), 'stdin ' + texts[0]);
      console.log('pending', sql('select id,text,in_flight from pending_messages order by id'));
      if (stage === 'burst') {
        await page.reload();
        await input.waitFor();
      }
      const second = page.locator(`[data-message="${ids[1]}"]`);
      await second.getByText('В очереди · ожидает передачи', {exact:true}).waitFor();
      assert.equal(await page.getByText(texts[1], {exact:true}).count(), 1);
      assert.equal(await page.getByLabel('Очередь сообщений').count(), 0);
      const pauseAfterReply = experimental && stage === 'after';
      if (pauseAfterReply) fs.writeFileSync(home + '/published', '');
      fs.unlinkSync(gate);
      if (pauseAfterReply) {
        await page.getByText('OK-' + texts[0], { exact: true }).waitFor();
        await page.getByText('В очереди · ожидает передачи', { exact: true }).waitFor({timeout:5000});
        await until(() => trace().includes('reply_to_user ' + texts[0]));
        assert.equal(sql('select status from sessions where id=1'), 'running');
        assert.deepEqual(queue.map((m) => m.clientMessageId), ids.slice(1));
        assert.ok(!trace().includes('stdin ' + texts[1]));
        fs.unlinkSync(home + '/published');
      }
      await until(
        () =>
          sql('select status from sessions where id=1') === 'idle' && !sql('select id from pending_messages'),
      );
      await page.getByText('OK-' + texts.at(-1), { exact: true }).waitFor();
      console.log(
        'adapter',
        trace().trim(),
        'history',
        accepted.map((m) => m.clientMessageId),
      );
      assert.deepEqual(
        trace().trim().split('\n'),
        texts.flatMap((t) => ['stdin ' + t, ...(experimental ? ['reply_to_user ' + t] : []), 'result ' + t]),
      );
      assert.deepEqual(
        accepted.map((m) => m.clientMessageId),
        ids,
      );
      assert.deepEqual(queue, []);
      for (const t of texts) assert.equal(await page.getByText('OK-' + t, { exact: true }).count(), 1);
      assert.equal(await page.getByLabel('Остановить текущий ход').count(), 0);
    }

    const [active, urgent] = experimental ? ['L2', 'M2'] : ['L', 'M'];
    const gate = home + '/after';
    fs.writeFileSync(gate, '');
    fs.writeFileSync(home + '/trace', '');
    sent.length = accepted.length = 0;
    await input.fill(active);
    await input.press('Enter');
    await until(() => accepted.length === 1);
    await input.fill(urgent);
    const interrupt = page.getByRole('button', { name: 'Прервать и отправить', exact: true });
    const decisions = [];
    for (const confirm of [false, true]) {
      page.once('dialog', async dialog => {
        decisions.push(dialog.type());
        if (confirm) await dialog.accept();
        else await dialog.dismiss();
      });
      await interrupt.click();
      if (!confirm) {
        assert.equal(await input.inputValue(), urgent);
        assert.equal(sent.length, 1);
        assert.equal(trace().trim(), 'stdin ' + active);
      }
    }
    assert.deepEqual(decisions, ['confirm', 'confirm']);
    await until(() => accepted.length === 2);
    assert.deepEqual(sent.map(m => [m.text, m.immediate]), [[active, false], [urgent, true]]);
    assert.deepEqual(accepted.map(m => m.clientMessageId), sent.map(m => m.clientMessageId));
    fs.unlinkSync(gate);
    await page.getByText('OK-' + urgent, { exact: true }).waitFor();
    await until(() => sql('select status from sessions where id=1') === 'idle');
    assert.deepEqual(trace().trim().split('\n'), [
      'stdin ' + active, 'interrupt ' + active, 'stdin ' + urgent,
      ...(experimental ? ['reply_to_user ' + urgent] : []), 'result ' + urgent,
    ]);
    assert.deepEqual(queue, []);
    console.log('explicit interrupt', trace().trim());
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
    for (const gate of ['before', 'after', 'published']) fs.rmSync(home + '/' + gate, { force: true });
    host.kill();
    await browser?.close();
    fs.rmSync(home, { force: true, recursive: true });
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
