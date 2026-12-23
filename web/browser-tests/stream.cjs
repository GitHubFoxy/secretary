// Linux, isolated network namespace, built web/dist. Run node web/browser-tests/stream.cjs [video-dir] [width] [reduce] from repo root.
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const home = fs.mkdtempSync('/tmp/stream-');
fs.symlinkSync(__dirname + '/fixtures/stream.py', home + '/codex');
const url = 'http://127.0.0.1:38001';
const host = spawn(execFileSync('which', ['bun'], { encoding: 'utf8' }).trim(), ['server/index.ts'], {
  stdio: ['ignore', 'pipe', 'inherit'],
  env: {
    HOME: home,
    PATH: home,
    SECRETARY_PORT: '38001',
    SECRETARY_MCP_PORT: '38002',
    SECRETARY_PREVIEW_PORT: '38003',
    SECRETARY_HARNESSES: 'codex',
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
async function until(test) {
  for (let i = 0; i < 200; i++) {
    if (await test()) return;
    await delay(30);
  }
  throw Error('Timeout waiting for Host');
}
async function check(browser,width,reducedMotion) {
  const touch=width<600, size={width,height:844}, shots=process.argv[2] && require('node:path').resolve(process.argv[2]);
  const page=await browser.newPage({viewport:size,hasTouch:touch,isMobile:touch,serviceWorkers:'block',reducedMotion,
    ...(shots && {recordVideo:{dir:shots,size}})});
  const token=require('node:crypto').randomBytes(32).toString('hex');
  sql("insert into devices values ('"+createHash('sha256').update(token).digest('hex')+"')",'auth');
  await page.context().addCookies([{url,name:'secretary',value:token}]);
  page.setDefaultTimeout(9000);
  let ws, partials=[];
  await page.routeWebSocket('**/ws',client=>{
    const server=client.connectToServer();
    ws=client;
    server.onMessage(raw=>{
      const event=JSON.parse(raw);
      if(event.type==='agent_preview' && event.text) partials.push(event.text);
      client.send(raw);
    });
  });
  page.on('pageerror',e=>console.error(e));
  await page.goto(url);
  const input=page.locator('#message'), list=page.locator('[aria-live="polite"].overscroll-contain');
  const down=page.getByRole('button',{name:'К последнему сообщению'});
  const send=async text=>{
    await input.fill(text);
    if(touch) await page.getByRole('button',{name:'Отправить',exact:true}).tap();
    else await input.press('Enter');
  };
  const top=async text=>{
    const y=await page.getByText(text,{exact:true}).last().evaluate(el=>el.closest('[data-message]').getBoundingClientRect().top);
    const diff=y-(await list.boundingBox()).y;
    assert(Math.abs(diff-12)<=2,'question offset '+diff);
  };
  const shot=async label=>{if(shots)await page.screenshot({path:shots+'/'+width+'-'+label+'.png'})};
  const idle=()=>until(()=>sql('select status from sessions where id=1')==='idle');
  const short='Встречаемся в парке?', long='Составь маршрут прогулки';
  await send(short);
  await page.getByText('Да, встретимся у входа в парк.',{exact:true}).last().waitFor();
  await idle(); await delay(350); await top(short); await shot('short');
  const before=partials.length;
  await send(long);
  await until(()=>partials.length>=before+3);
  await top(long);
  await shot('stream');
  ws.close();
  await until(()=>partials.length>=before+4);
  assert.equal(partials.at(-1),partials.at(-2));
  await top(long);
  fs.writeFileSync(home+'/resume','');
  await down.waitFor().catch(async e=>{await shot('failed');throw e});
  await top(long);
  await idle(); await delay(300);
  await top(long);
  const remaining=()=>list.evaluate(e=>e.scrollHeight-e.clientHeight-e.scrollTop);
  assert(await remaining()>100);
  await shot('long');
  const reading=()=>list.evaluate(e=>e.scrollTop);
  const position=await reading();
  ws.send(JSON.stringify({type:'message',sessionId:1,message:{cursor:10000,kind:'report',
    text:'Проверил расписание.',report:{id:2,harness:'codex'}}}));
  await page.getByText('Проверил расписание.').waitFor({state:'attached'});
  await delay(150);
  assert.equal(await reading(),position);
  await top(long);
  if (reducedMotion==='no-preference') {
    await down.click();
    await delay(80);
    await list.dispatchEvent(touch?'touchmove':'wheel');
    const left=await remaining();
    await delay(480);
    assert(left>0 && Math.abs(left-await remaining())<2);
  }
  await page.evaluate(()=>{window.land=[];document.addEventListener('animationstart',e=>window.land.push(e.animationName));});
  if(touch) await down.tap();
  else {await down.hover(); await delay(300); await page.mouse.down(); await delay(130); await page.mouse.up();}
  if(reducedMotion==='no-preference') await page.waitForFunction(()=>window.land.some(n=>n.includes('land')),null,{timeout:1600});
  await down.waitFor({state:'hidden'});
  assert(await remaining()<=1);
  if (reducedMotion==='reduce') assert.deepEqual(await page.evaluate(()=>window.land),[]);
  await shot('bottom');
  const first='Внеси изменения', last='Добавь музей';
  for(const text of [first,'Сократи путь',last]) await send(text);
  await page.getByText(/Учёл оба уточнения/).last().waitFor();
  await idle(); await delay(350);
  await top(last);
  const replies=await page.locator('[data-reply]').allTextContents();
  assert.equal(replies.filter(t=>t.includes('На весь путь')).length,1);
  assert.equal(replies.filter(t=>t.includes('Учёл оба уточнения')).length,1);
  await shot('steer');
  console.log({width,reducedMotion,snapshots:partials.length,answers:replies.length});
  const video=page.video();
  await page.close();
  if(video) { await video.saveAs(shots+'/'+width+'-'+reducedMotion+'.webm'); await video.delete(); }
}

(async()=>{
  let browser;
  try {
    await started;
    browser=await chromium.launch({executablePath:'/usr/lib/chromium/chromium',args:['--no-sandbox']});
    await check(browser,Number(process.argv[3] || 1280),process.argv[4] || 'no-preference');
  } finally {await browser?.close();host.kill();}
})();
