// Run from repo root in an isolated Linux network namespace with a built web/dist.
const {chromium} = require('playwright-core');
const fs = require('node:fs');
const {spawn,execFileSync} = require('node:child_process');
const assert = require('node:assert/strict');
const {randomBytes,createHash} = require('node:crypto');
const cleanup = [];
async function start(port) {
  const home = fs.mkdtempSync('/tmp/artifacts-');
  fs.symlinkSync(__dirname+'/fixtures/artifacts.py',home+'/codex');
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
  return {url,token,sql,headers:{'X-Secretary-Host':sql('select uuid from reply_host')}};
}
async function run(browser) {
  const a = await start(38001), b = await start(38011);
  const violations = [];
  async function client(user, mobile=false) {
    const page = await browser.newPage(mobile ? {isMobile:true,hasTouch:true,viewport:{width:390,height:844}} : {viewport:{width:1280,height:800}});
    page.setDefaultTimeout(8000);
    page.on('pageerror',err=>violations.push(err.message));
    page.on('request',req=>{if(req.url().includes('/blocked-')) violations.push(req.url());});
    await page.addInitScript(()=>window.addEventListener('message',e=>{if(e.data==='ran') window.ran=true;}));
    if(user) await page.context().addCookies([{url:user.url,name:'secretary',value:user.token}]);
    return page;
  }
  const pc=await client(a), phone=await client(a,true), anon=await client(), other=await client(b);
  const shot=async(page,name)=>{if(process.argv[2]) await page.screenshot({path:process.argv[2]+'/'+name+'.png'});};
  async function send(page,text) {
    await page.locator('#message').fill(text);
    await page.getByRole('button',{name:'Отправить',exact:true}).click();
  }
  const content = (page,text)=>page.frameLocator('iframe[title="Просмотр документа"]').getByText(text).waitFor();
  await pc.goto(a.url);
  await send(pc,'Сделай маршрут на воскресенье');
  const card = pc.getByRole('button',{name:/Приватный HTML/}).first();
  await card.waitFor();
  await shot(pc,'card');
  await card.click();
  await content(pc,'Ботанический сад');
  const id = a.sql('select id from html_versions limit 1');
  const link='/?artifact='+id;
  assert.ok(pc.url().includes(id));
  await phone.goto(a.url);
  await send(phone,'Замени сад на кофейню');
  await content(pc,'Кофейня');
  await shot(pc,'desktop');
  await phone.goto(a.url+link);
  await content(phone,'Кофейня');
  await shot(phone,'phone');
  await phone.getByLabel('Версия',{exact:true}).selectOption('1');
  await content(phone,'Ботанический сад');
  await shot(phone,'history');
  await phone.getByText('Восстановить',{exact:true}).tap();
  await content(pc,'Ботанический сад');
  await pc.reload();
  await content(pc,'Ботанический сад');
  assert.equal(a.sql('select count(*) from html_versions'), '3');
  const saved = pc.waitForEvent('download');
  await pc.getByText('Скачать HTML',{exact:true}).click();
  assert.equal(fs.readFileSync(await (await saved).path(),'utf8').trim(),a.sql('select html from html_versions where version=1'));
  const api='/api/artifacts/'+id;
  for (const suffix of ['','/versions/1','/versions/2/download','/images/a.png','/versions/1/restore']) {
    const method=suffix.endsWith('restore')?'POST':'GET';
    for (const [page,user,headers,status] of [[anon,a,a.headers,401],[other,b,b.headers,404],[other,b,a.headers,409],[pc,a,{},403]]) {
      const result=await page.request.fetch(user.url+api+suffix,{method,headers});
      assert.equal(result.status(),status,suffix);
    }
  }
  assert.equal((await pc.request.post(a.url+api+'/versions/1/restore',{headers:{...a.headers,'If-Match':'"2"'}})).status(),412);
  const direct = api+'/versions/1/download?host='+a.headers['X-Secretary-Host'];
  assert.equal((await anon.request.get(a.url+direct)).status(),401);
  assert.equal((await other.request.get(b.url+direct)).status(),409);
  await other.goto(b.url+link);
  await other.getByText('Документ недоступен').waitFor();
  await shot(other,'denied');
  assert.equal(await pc.evaluate(()=>window.ran),undefined);
  assert.deepEqual(violations,[]);
  console.log('PASS create, checkout, edit, live refresh, stable link, history, restore, reload, download, sandbox, 22 access checks, stale restore');
}
(async()=>{
  const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox','--disable-gpu']});
  try {await run(browser);} finally {await browser.close(); for(const stop of cleanup) stop();}
})().catch(err=>{console.error(err);process.exitCode=1;});
