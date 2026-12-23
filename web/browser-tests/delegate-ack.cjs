// Run only via delegate-ack.sh.
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const url = 'http://127.0.0.1:38001';
const failures = [];

async function until(test, diagnostic) {
  const end = Date.now() + 20000;
  while (!(await test())) {
    if (Date.now() > end) throw Error(diagnostic());
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}

async function run(browser, mode) {
  const home = fs.mkdtempSync('/tmp/ack-');
  fs.mkdirSync(home + '/.secretary');
  fs.mkdirSync(home + '/specialist');
  fs.symlinkSync(__dirname + '/delegate-ack.py', home + '/codex');
  const env = { HOME: home, PATH: home, SECRETARY_HARNESSES: 'codex',
    SECRETARY_PORT: '38001', SECRETARY_MCP_PORT: '38002', SECRETARY_PREVIEW_PORT: '38003' };
  execFileSync('/tools/bun', ['-e', `
    import { openDatabase } from './server/database';
    const db = openDatabase(process.env.HOME + '/.secretary/secretary.sqlite');
    db.run("INSERT INTO sessions(id,parent_id,name,harness,model,folder,status) VALUES (1,NULL,NULL,'codex','test',?,'idle'),(42,1,'Tester','codex','test',?,'idle')",
      [process.env.HOME+'/.secretary', process.env.HOME+'/specialist']);
    db.run("INSERT OR REPLACE INTO owner_settings VALUES ('experimentalMode',?)", [${mode}]);
  `], { env });
  const sql = (query, db = 'secretary') => execFileSync('sqlite3',
    ['-cmd', '.timeout 2000', home + '/.secretary/' + db + '.sqlite', query], { encoding: 'utf8' }).trim();
  const log = name => fs.existsSync(home+'/'+name) ? fs.readFileSync(home+'/'+name,'utf8').trim().split('\n') : [];
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(15000);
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
        if (msg.type === 'message' && msg.sessionId === 1) live.push(msg.message);
        if (msg.type === 'reply' && requests.delete(msg.requestId)) {
          history = msg.messages;
          reads++;
        }
      });
    });
    const input = page.getByPlaceholder('Напишите сообщение');
    const replies = page.locator('[data-reply]:visible');
    const texts = [];
    async function send(...batch) {
      if (batch.length > 1) fs.writeFileSync(home + "/hold", "");
      for (const [index, text] of batch.entries()) {
        await input.fill(text);
        if (index) await page.getByLabel("Отправить", {exact:true}).click();
        else await input.press("Enter");
        texts.push(text);
      }
      if (batch.length > 1) {
        await until(() => sql("select count(*) from pending_messages where session_id=1 and in_flight=0") === String(batch.length-1), () => "queue timeout");
        fs.unlinkSync(home + "/hold");
      }
      if (batch[0] === 'single') {
        await until(() => fs.existsSync(home+'/ready'), () => 'begin_delegation timeout');
        await page.getByText('Сейчас разберусь.', {exact:true}).waitFor();
        assert.deepEqual(log('received'), []);
        assert.equal(sql('select count(*) from pending_messages where session_id=42'), '0');
        console.log({mode, stage:'visible before send', received:log('received')});
        if (process.env.SAVE_SHOTS === '1') await page.screenshot({path:'screenshots/before-'+mode+'.png'});
        fs.writeFileSync(home+'/go', '');
      }
      const tasks = texts.filter(t => t !== 'normal');
      await until(() => log('received').length >= tasks.length &&
        !sql("select id from sessions where status!='idle' union all select id from pending_messages"),
        () => JSON.stringify([log('sent'), log('received'), live, sql('select id,status from sessions')]));
      assert.deepEqual(log('sent'), texts.map(t => mode+' '+t));
      assert.deepEqual(log('received'), tasks.map(t => 'PRIVATE-TASK-'+t));
      assert.equal(sql("select count(*) from events where session_id=1 and json_extract(json, '$.params.item.phase')='commentary'"), String(texts.length));
    }
    async function check(stage, messages) {
      const agents = messages.filter(m => m.kind === 'agent' && !m.progress);
      for (const m of agents) await page.locator(`[data-reply="${m.cursor}"]`).waitFor();
      const visible = await replies.allInnerTexts();
      console.log({ mode, stage, agents: agents.map(m => m.text), visible });
      try {
        assert.deepEqual(messages.filter(m => m.kind === 'user' && !m.report).map(m => m.text), texts);
        assert.equal(agents.length, texts.length);
        assert.deepEqual(messages.filter(m => (m.kind === 'user' && !m.report) || agents.includes(m)).map(m => m.kind),
          texts.flatMap(() => ['user', 'agent']));
        assert.equal(visible.length, texts.length);
        for (const [i, { text }] of agents.entries()) {
          if (texts[i] === 'normal') assert.equal(text, 'Обычный ответ');
          else assert.equal(text, 'Сейчас разберусь.');
          assert.doesNotMatch(text, /PRIVATE-TASK/);
          assert.ok(visible[i].includes(text));
        }
        assert.doesNotMatch(await page.locator('body').innerText(), /принято сервером|в очереди|PRIVATE-TASK|NO_REPLY|Промежуточный комментарий/);
      } catch (error) {
        failures.push({ mode, stage, error: error.message });
      }
    }
    await page.goto(url);
    await input.waitFor();
    await send('normal');
    await check('normal', live);
    await send('single');
    await check('live', live);
    await send('fast1','fast2','fast3');
    await check('burst', live);
    for (const stage of ['reload','reconnect']) {
      const before = reads;
      if (stage === 'reload') await page.reload();
      else await page.evaluate(() => window.chatSocket.close());
      await until(() => reads > before, () => stage + ': missing read');
      await input.waitFor();
      await check(stage, history);
    }
  } finally {
    await page.close();
    if (host.exitCode === null && host.signalCode === null) {
      host.kill();
      await once(host, 'exit');
    }
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: '/usr/lib/chromium/chromium', args: ['--no-sandbox'] });
  try {
    for (const mode of [0,1]) await run(browser, mode);
    if (failures.length) throw Error(failures.map(f => `mode=${f.mode} ${f.stage}: ${f.error}`).join('\n'));
  } finally {
    await browser.close();
  }
})();
