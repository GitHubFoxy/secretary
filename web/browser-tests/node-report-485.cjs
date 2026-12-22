// Run only via node-report-485.sh.
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const url = 'http://127.0.0.1:38001';

async function until(test, diagnostic) {
  const end = Date.now() + 20000;
  while (!(await test())) {
    if (Date.now() > end) throw Error(diagnostic());
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}

async function run(browser, mode, width, status) {
  function sandbox(dir) {
    fs.mkdirSync(dir + '/.secretary', {recursive:true});
    fs.symlinkSync(__dirname + '/node-report-485.py', dir + '/codex');
    return dir;
  }
  const root = '/tmp/report-' + [width, mode, status].join('-');
  const home = sandbox(root + '/host'), remote = sandbox(root + '/node');
  const steer = status === 'running';
  if (steer) fs.writeFileSync(home+'/supports-steer', '');
  const env = { HOME: home, PATH: home, SECRETARY_HARNESSES: 'codex',
    SECRETARY_PORT: '38001', SECRETARY_MCP_PORT: '38002', SECRETARY_PREVIEW_PORT: '38003' };
  const nodeEnv = { HOME: remote, PATH: remote, SECRETARY_HARNESSES: 'codex' };
  const startNode = () => spawn('/tools/bun', ['server/node-agent.ts', 'run'], { env: nodeEnv, stdio: 'inherit' });
  async function stop(child) {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
  }
  execFileSync('/tools/bun', ['-e', `
    import { openDatabase } from './server/database';
    import { Nodes } from './server/nodes';
    const db = openDatabase(process.env.HOME + '/.secretary/secretary.sqlite');
    const nodes = new Nodes(db, () => {});
    const {code} = nodes.issue('TestNode');
    const body = JSON.stringify({code});
    const result = await nodes.pair(new Request('${url}/node/pair', {method:'POST', body, headers:{'content-length':String(body.length)}}));
    const credentials = await result.json();
    await Bun.write('${remote}/.secretary/node.json', JSON.stringify({host:'${url}', ...credentials}));
    db.run("INSERT INTO sessions(id,parent_id,name,harness,model,folder,status,node_id) VALUES (1,NULL,NULL,'codex','test',?,'idle',NULL),(42,NULL,'Standalone','codex','test',?,'idle',?)",
      [process.env.HOME+'/.secretary','${remote}', credentials.id]);
    db.run("INSERT OR REPLACE INTO owner_settings VALUES ('experimentalMode',?)", [${mode}]);
  `], { env });
  const sql = (query, db = 'secretary') => execFileSync('sqlite3',
    ['-cmd', '.timeout 2000', home + '/.secretary/' + db + '.sqlite', query], { encoding: 'utf8' }).trim();
  const inputs = dir => fs.existsSync(dir+'/inputs')
    ? fs.readFileSync(dir+'/inputs','utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const viewport = {width, height: width === 390 ? 844 : 800};
  const page = await browser.newPage({ serviceWorkers: 'block', viewport });
  page.setDefaultTimeout(15000);
  let node;
  const host = spawn('/tools/bun', ['server/index.ts'], { env, stdio: ['ignore','pipe','inherit'] });
  try {
    let output = '';
    host.stdout.on('data', data => output += data);
    await until(() => output.includes('Secretary: ' + url), () => 'Host startup failed');
    const token = randomBytes(32).toString('hex');
    sql("insert into devices values ('" + createHash('sha256').update(token).digest('hex') + "')", 'auth');
    await page.context().addCookies([{ url, name: 'secretary', value: token }]);
    await page.addInitScript(() => {
      localStorage.setItem('secretary-show-progress', '0');
      window.WebSocket = class extends WebSocket {
        constructor(...args) {
          super(...args);
          if (this.url.endsWith('/ws')) window.chatSocket = this;
        }
      };
    });
    let online, queue = [];
    let reads = 0, history;
    const live = [];
    page.on('websocket', socket => {
      const requests = new Set();
      socket.on('framesent', ({ payload }) => {
        const cmd = JSON.parse(payload);
        if (cmd.type === 'read' && cmd.id === 1) requests.add(cmd.requestId);
      });
      socket.on('framereceived', ({ payload }) => {
        const msg = JSON.parse(payload);
        if (msg.type === "nodes") online = msg.nodes.find(n => n.name === "TestNode")?.online;
        if (msg.type === "queue" && msg.sessionId === 1) queue = msg.items;
        if (msg.type === 'message' && msg.sessionId === 1) live.push(msg.message);
        if (msg.type === 'reply' && requests.delete(msg.requestId)) {
          history = msg.messages;
          reads++;
        }
      });
    });
    const input = page.getByPlaceholder('Напишите сообщение');
    const report = `[report #42 codex ${remote}] pong`;
    const diagnostic = () => JSON.stringify({online, queue, live, host:inputs(home), node:inputs(remote)});
    const idle = () => !sql("select id from sessions where status!='idle' union all select id from pending_messages union all select child_id from pending_reports");
    async function send(text) {
      await input.fill(text);
      await input.press('Enter');
    }
    function checkContext() {
      assert.deepEqual(inputs(home), [[!!mode, 'delegate'], [!!mode, report]]);
      assert.equal(sql('select count(*) from sessions where id=42 and parent_id is null and node_id is not null'), '1');
    }
    let cursors;
    async function check(stage, messages) {
      checkContext();
      const reports = messages.filter(m => m.kind === 'report');
      assert.deepEqual(reports.map(m => [m.report.id, m.text]), [[42, 'pong']]);
      const actual = fs.readFileSync(home+'/status', 'utf8');
      assert.equal(actual, status);
      const ack = actual === 'running' ? 'Специалист #42 — принято сервером.' : 'Специалист #42 — в очереди.';
      const answers = messages.filter(m => m.kind === 'agent' || m.kind === 'error');
      assert.deepEqual(answers.map(m => [m.kind, !!m.progress, m.text]), [['agent', false, ack]]);
      assert.equal(reports[0].cursor < answers[0].cursor, steer);
      const ids = [answers[0].cursor, reports[0].cursor];
      if (stage === 'live') cursors = ids;
      else assert.deepEqual(ids, cursors);
      await page.locator(`[data-reply="${answers[0].cursor}"]`).getByText(ack, {exact:true}).waitFor();
      const card = page.locator(`[data-message="1:${reports[0].cursor}"]`);
      await card.getByText('pong', {exact:true}).waitFor();
      const cards = await page.getByText('pong', {exact:true}).count();
      assert.equal(cards, 1);
      const replies = await page.locator('[data-reply]').count();
      assert.equal(replies, 1);
      assert.doesNotMatch(await page.locator('body').innerText(), /NO_REPLY|\[report |private-answer/);
      if (process.env.SAVE_SHOTS === '1') {
        await page.screenshot({path: 'screenshots/' + [width, mode, status, stage].join('-') + '.png', animations:'disabled'});
      }
    }
    await page.goto(url);
    await input.waitFor();
    node = startNode();
    await until(() => online, diagnostic);
    if (status === 'queued') {
      fs.writeFileSync(remote+'/busy', '');
      await page.evaluate(() => window.chatSocket.send(JSON.stringify({
        type:'send', id:42, text:'busy', requestId:'private', clientMessageId:crypto.randomUUID(),
      })));
      await until(() => inputs(remote).length === 1, diagnostic);
    }
    fs.writeFileSync(home+'/hold', '');
    await send('delegate');
    await until(() => fs.existsSync(home+'/status'), diagnostic);
    if (status === 'queued') fs.unlinkSync(remote+'/busy');
    await until(() => steer ? live.some(m => m.kind === 'report')
      : queue.some(q => q.report?.id === 42 && q.reportText === 'pong'), diagnostic);
    await page.getByText('pong', {exact:true}).waitFor();
    await stop(node);
    await until(() => online === false, diagnostic);
    node = startNode();
    await until(() => online, diagnostic);
    if (steer) checkContext();
    else assert.deepEqual(inputs(home), [[!!mode, 'delegate']]);
    fs.unlinkSync(home+'/hold');
    await until(() => inputs(home).length >= 2 && idle() && live.some(m => m.kind === 'report') && live.some(m => m.kind === 'agent'), diagnostic);
    assert.ok(fs.existsSync(home+'/returned'), diagnostic());
    await check('live', live);
    for (const stage of ['reconnect', 'reload']) {
      const before = reads;
      if (stage === 'reload') await page.reload();
      else await page.evaluate(() => window.chatSocket.close());
      await until(() => reads > before && online, diagnostic);
      await check(stage, history);
    }
    await page.getByRole('button', {name:'Standalone', exact:true}).click();
    await page.waitForURL(/session=42/);
    await send('private');
    await page.getByText('private-answer', {exact:true}).waitFor();
    await until(idle, diagnostic);
    const expected = status === 'queued' ? ['busy', 'ping', 'private'] : ['ping', 'private'];
    assert.deepEqual(inputs(remote).map(([, text]) => text), expected);
    const before = reads;
    await page.goto(url);
    await until(() => reads > before, diagnostic);
    await check('after-private', history);
    console.log({mode, width, status, cursors});
  } finally {
    await stop(node);
    await page.close();
    await stop(host);
  }
}

(async () => {
  const browser = await chromium.launch({executablePath:'/usr/lib/chromium/chromium', args:['--no-sandbox']});
  try {
    for (const width of [390, 1280]) {
      for (const mode of [0, 1]) {
        for (const status of ['running', 'queued']) await run(browser, mode, width, status);
      }
    }
  } finally {
    await browser.close();
  }
})();
