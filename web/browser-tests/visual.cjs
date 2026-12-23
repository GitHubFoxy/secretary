// Run from repo root in an isolated Linux network namespace with a built web/dist.
const {chromium} = require('playwright-core');
const fs = require('node:fs');
const {spawn,execFileSync} = require('node:child_process');
const assert = require('node:assert/strict');
const {randomBytes,createHash} = require('node:crypto');
const cleanup = [];
async function start(port) {
  const home = fs.mkdtempSync('/tmp/visual-');
  fs.symlinkSync(__dirname+'/fixtures/visual.py',home+'/codex');
  const url = 'http://127.0.0.1:'+port;
  const host = spawn(execFileSync('which',['bun'],{encoding:'utf8'}).trim(),['server/index.ts'],{
    stdio:['ignore','pipe','inherit'],env:{HOME:home,PATH:home,SECRETARY_PORT:String(port),
    SECRETARY_MCP_PORT:String(port+1),SECRETARY_PREVIEW_PORT:String(port+2),SECRETARY_HARNESSES:'codex'}});
  cleanup.push(()=>{host.kill();fs.rmSync(home,{force:true,recursive:true});});
  await new Promise((resolve,reject)=>{
    host.once('exit',()=>reject(Error('Host exited')));
    host.stdout.on('data',data=>{if(data.toString().includes('Secretary: '+url)) resolve();});
  });
  const sql = (query,db='secretary')=>execFileSync('sqlite3',[home+'/.secretary/'+db+'.sqlite',query],{encoding:'utf8'}).trim();
  const token = randomBytes(32).toString('hex');
  sql("insert into devices values ('"+createHash('sha256').update(token).digest('hex')+"')",'auth');
  return {home,url,token,sql,headers:{'X-Secretary-Host':sql('select uuid from reply_host')}};
}
async function run(browser) {
  const a = await start(38001);
  const violations = [];
  async function client(user, mobile=false) {
    const viewport = mobile ? {width:390,height:844} : {width:1280,height:800};
    const page = await browser.newPage({isMobile:mobile,hasTouch:mobile,viewport,
      recordVideo:process.argv[3] ? {dir:process.argv[3],size:viewport} : undefined});
    page.setDefaultTimeout(8000);
    page.on('pageerror',err=>violations.push(err.message));
    page.on('request',req=>{if(req.url().includes('/blocked-')) violations.push(req.url());});
    await page.addInitScript(()=>window.addEventListener('message',e=>{if(e.data==='ran') window.ran=true;}));
    if(user) await page.context().addCookies([{url:user.url,name:'secretary',value:user.token}]);
    return page;
  }
  const pc=await client(a), phone=await client(a,true);
  const sent = [], previews = [];
  let drop = true;
  await pc.routeWebSocket('**/ws', client=>{
    const server=client.connectToServer();
    let lost;
    client.onMessage(raw=>{
      const msg=JSON.parse(raw);
      if (msg.type==='send' && msg.text.startsWith('Пройду')) {
        sent.push(msg);
        if (drop) { lost=msg.requestId; drop=false; }
      }
      server.send(raw);
    });
    server.onMessage(raw=>{
      const msg=JSON.parse(raw);
      if (msg.type==='agent_preview' && msg.text) previews.push(msg.text);
      if (lost && msg.type==='reply' && msg.requestId===lost) {
        client.close(); server.close();
      } else client.send(raw);
    });
  });
  const shot=async(page,name)=>{if(process.argv[2]) await page.screenshot({path:process.argv[2]+'/'+name+'.png'});};
  await pc.goto(a.url);
  await pc.locator('#message').fill('Покажи маршрут');
  await pc.locator('#message').press('Enter');
  await pc.waitForTimeout(2000);

  for (const [page,name,km] of [[pc,'desktop','6'],[phone,'phone','8']]) {
    if(page===phone)await page.goto(a.url);
    const frame=page.frameLocator('iframe[title="Визуализация"]');
    await frame.getByText('Автономно').waitFor();
    const visual=page.locator('.visual');
    assert.equal(await visual.locator('button').count(),0);
    await frame.getByText('22:00').waitFor();
    assert.equal(await visual.getByText('Дистанция прогулки',{exact:true}).count(),0);
    const geometry=await visual.evaluate(el=>{
      const iframe=el.querySelector('iframe');
      const body=iframe.contentDocument.body;
      const sky=body.querySelector('.sky');
      const style=iframe.contentWindow.getComputedStyle(sky);
      return {
        transparent:[el,iframe,body].every(n=>getComputedStyle(n).backgroundColor==='rgba(0, 0, 0, 0)'),
        flush:getComputedStyle(body).padding==='0px' && el.parentElement.clientWidth===iframe.clientWidth,
        fits:sky.offsetHeight<=iframe.clientHeight && body.scrollWidth<=iframe.clientWidth,
        gradient:style.backgroundImage.includes('linear-gradient') && style.borderRadius==='26px' && style.overflow==='hidden',
        dark:iframe.contentWindow.getComputedStyle(body).colorScheme==='dark',
      };
    });
    assert.deepEqual(geometry,{transparent:true,flush:true,fits:true,gradient:true,dark:true});
    await shot(page,name+'-inline');
    await frame.locator('nav').evaluate(n=>n.style.paddingTop='700px');
    await page.waitForFunction(()=>{
      const f=document.querySelector('[data-visual]');
      return f.contentDocument.querySelector('time').getBoundingClientRect().bottom<=f.clientHeight && f.clientHeight>700;
    });
    await frame.locator('nav').evaluate(n=>n.style.paddingTop='');
    await page.waitForFunction(()=>document.querySelector('[data-visual]').clientHeight<700);
    for (let i=3;i<Number(km);i++) await frame.locator('input').press('ArrowRight');
    await frame.getByText(km+' км').waitFor();
    await frame.getByText('Выбрать').click();
    await shot(page,name+'-selected');
    await page.getByText('Проверить ответ').click();
    await page.locator('dialog[open]').getByText('Пройду '+km+' км').waitFor();
    await shot(page,name+'-review');
    if (page===pc) {
      assert.equal(sent.length,0);
      await page.locator('dialog[open]').getByText('Отмена').click();
      assert.equal(sent.length,0);
      await page.getByText('Проверить ответ').click();
    }
    await page.getByText('Отправить в чат').dblclick({timeout:4000});
    await page.getByText('Ответ отправлен').waitFor();
    await frame.getByText(km+' км').waitFor();
    await page.getByText('Принял ответ.').last().waitFor();
    await page.waitForTimeout(700);
    await shot(page,name+'-sent');
    if(page.video()) { const video=page.video(); await page.close(); await video.saveAs(process.argv[3]+'/'+name+'.webm'); }
  }
  assert.deepEqual(fs.readFileSync(a.home+'/received','utf8').trim().split('\n'),['Покажи маршрут','Пройду 6 км','Пройду 8 км']);
  assert.deepEqual(violations,[]);
  assert.equal(sent.length,2);
  assert.equal(sent[0].clientMessageId,sent[1].clientMessageId);
  assert.ok(sent.every(m=>m.id===1));
  if(process.env.STREAM) assert.ok(previews.some(t=>t.includes('Выберите')));
  console.log('ACK lost, UUID reused, CLI accepted once, previews:',previews.length);
  console.log('PASS');
}
(async()=>{
  const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox','--disable-gpu']});
  try {await run(browser);} finally {await browser.close(); for(const stop of cleanup) stop();}
})().catch(err=>{console.error(err);process.exitCode=1;});
