// Exercise shipped Connect UI and source handler. All browser traffic terminates here.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {sources} from '../../server/social/sources.js';
const {chromium} = await import(process.env.PLAYWRIGHT || 'playwright-core');
const origin = 'https://host.invalid';
const browser = await chromium.launch({executablePath:process.env.CHROME || '/usr/bin/chromium',
  ignoreDefaultArgs:['--disable-back-forward-cache'],
  args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
let profile;
try {
  const calls = [];
  const unexpected = [];
  const handler = sources({origin,clientId:'fixture',allowFreeRead:()=>true,
    async send(url,options) {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path === '/2/oauth2/token' && options.body.get('code') === 'fixture' && options.body.get('code_verifier'))
        return Response.json({access_token:'synthetic',token_type:'bearer'});
      if (path === '/2/oauth2/revoke') return Response.json({});
      if (path === '/2/users/me') return Response.json({data:{id:'42'}});
      if (path === '/2/users/42/bookmarks') return Response.json({data:[{id:'7',text:'not visible'}]});
      unexpected.push(path);
      throw Error();
    },
    async openProfile() {
      profile = await browser.newContext({serviceWorkers:'block'});
      await profile.route('**/*',route=>{
        const url = new URL(route.request().url());
        if (url.origin !== 'https://www.youtube.com') {
          unexpected.push(url.host);
          return route.abort();
        }
        calls.push(url.pathname);
        return route.fulfill({contentType:'text/html',body:`<ytd-masthead><button id="avatar-btn">Test</button></ytd-masthead>
          <ytd-browse page-subtype="history"><ytd-video-renderer><a id="video-title" href="/watch?v=abcdefghijk">Title</a></ytd-video-renderer></ytd-browse>`});
      });
      return profile;
    }});
  const context = await browser.newContext({serviceWorkers:'block'});
  const peer = await context.newPage();
  peer.setDefaultTimeout(7000);
  let phone = 'bound';
  await context.route('**/*',async route=>{
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === 'https://x.com' && url.pathname === '/i/oauth2/authorize') {
      assert.equal(url.searchParams.get('code_challenge_method'),'S256');
      const callback = new URL(url.searchParams.get('redirect_uri'));
      callback.searchParams.set('state',url.searchParams.get('state'));
      callback.searchParams.set('code','fixture');
      return route.fulfill({contentType:'text/html',body:'<a href="'+callback.href+'">Allow fixture</a>'});
    }
    if (url.origin !== origin) {
      unexpected.push(url.host);
      return route.abort();
    }
    if (url.pathname === '/api/connect/sources') {
      const body = req.postData();
      const response = await handler(new Request(req.url(),{method:req.method(),headers:{
        ...req.headers(),'content-length':String(Buffer.byteLength(body))},body}),req.frame().page() === peer ? 'other-device' : 'fixture-owner');
      return route.fulfill({status:response.status,body:await response.text(),contentType:'application/json'});
    }
    if (url.pathname === '/api/connect') {
      if (req.postDataJSON().op === 'revoke') phone = 'unbound';
      return route.fulfill({json:{status:phone}});
    }
    if (!['/connect','/connect.js'].includes(url.pathname)) return route.abort();
    const js = url.pathname.endsWith('.js');
    return route.fulfill({contentType:js?'text/javascript':'text/html; charset=utf-8',
      body:await readFile('web/public/connect.'+(js?'js':'html'))});
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const click = (id,name)=>page.locator(id).getByRole('button',{name,exact:true}).click();
  const status = (id,text)=>page.locator(id+' p').filter({hasText:text}).waitFor();
  const second = async (id,op)=>{
    const body = JSON.stringify({id,op});
    const response = await handler(new Request(origin+'/api/connect/sources',{method:'POST',
      headers:{origin,'content-type':'application/json','content-length':String(body.length)},body}),'other-device');
    return response.json();
  };
  await peer.goto(origin+'/connect');
  await peer.locator('#x[data-status="disconnected"]').waitFor();
  await page.goto(origin+'/connect');
  await page.evaluate(()=>window.addEventListener('pageshow',event=>{
    if (event.persisted) document.body.dataset.restored = 'yes';
  }));
  await click('#x','Подключить');
  await page.getByText('Allow fixture').waitFor();
  assert.equal((await second('x','revoke')).status,'disconnected');
  await page.evaluate(()=>history.back());
  await page.locator('body[data-restored="yes"]').waitFor();
  await page.locator('#x[data-status="disconnected"] button:enabled').waitFor();
  assert.deepEqual(calls,[]);
  console.log('PASS OAuth Back: BFCache restored, remote revoke observed, reconnect enabled');
  await click('#youtube','Подключить');
  await status('#youtube','Войдите');
  await click('#youtube','Проверить');
  await status('#youtube','Найдено записей — 1');
  await click('#x','Подключить');
  await page.getByText('Allow fixture').click();
  await status('#x','Доступ разрешён');
  assert.equal(page.url(),origin+'/connect');
  await click('#x','Проверить');
  await status('#x','Найдено записей — 1');
  await click('main > article','Отозвать ключ');
  await Promise.all([page.waitForResponse(r=>r.url()===origin+'/api/connect'),click('main > article','Отозвать')]);
  assert.equal(phone,'unbound');
  await page.reload();
  for (const id of ['#x','#youtube']) await status(id,'Найдено записей — 1');
  for (const width of [360,1280]) {
    await page.setViewportSize({width,height:900});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({path:'connect-'+width+'.png',fullPage:true});
  }
  assert.deepEqual((await second('x','state')).x,{status:'other_device'});
  assert.deepEqual(await second('x','check'),{status:'other_device'});
  assert.deepEqual(await second('youtube','check'),{status:'other_device'});
  const peerX = peer.locator('#x');
  await peerX.getByRole('button',{name:'Отозвать'}).waitFor();
  assert.equal(await peerX.locator('button').count(),1);
  assert.ok(!(await peerX.innerText()).includes('Найдено записей'));
  // Complete both transitions between two reads of the original device.
  await page.waitForResponse(r=>r.url()===origin+'/api/connect/sources' && r.request().postDataJSON().op==='state');
  await peerX.getByRole('button',{name:'Отозвать'}).click();
  await peerX.locator('button',{hasText:'Подключить'}).waitFor();
  assert.equal((await second('x','connect')).status,'pending');
  await status('#x','другого устройства');
  assert.ok(!(await page.locator('#x').innerText()).includes('Найдено записей'));
  assert.equal(await page.locator('#x button').count(),1);
  assert.equal((await second('x','revoke')).status,'disconnected');
  await status('#x','через OAuth');
  let started;
  const waiting = new Promise(resolve=>started=resolve);
  await profile.route('**/feed/history',route=>{
    calls.push('/feed/history');
    started();
    // Simulate a provider that never responds. Revoke must close the profile.
  });
  await click('#youtube','Проверить');
  await Promise.race([waiting,page.waitForTimeout(3000).then(()=>{throw Error('History request missing');})]);
  assert.equal((await second('youtube','revoke')).status,'disconnected');
  await status('#youtube','отдельное окно');
  assert.ok(!browser.contexts().includes(profile));
  for (const id of ['x','youtube']) {
    const result = await page.evaluate(async id=>(await fetch('/api/connect/sources',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,op:'check'})})).json(),id);
    assert.equal(result.status,'disconnected');
  }
  assert.deepEqual(calls,['/','/feed/history','/2/oauth2/token','/2/users/me','/2/users/42/bookmarks','/2/oauth2/revoke','/feed/history']);
  assert.deepEqual(unexpected,[]);
  console.log('PASS Connect 360/1280, OAuth PKCE, separate YouTube context, phone revoke, reload, pre-opened second device: X revoke and reconnect, hung YouTube check cancelled without reload, zero further provider requests');
} finally { await browser.close(); }
