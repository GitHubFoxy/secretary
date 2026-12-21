// Run with one or two VITE_HOSTED=1 build directories. The gateway may hand the same tab to another account.
import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const [, , dist, next] = process.argv;
const build = dir => JSON.parse(readFileSync(join(dir,'build-version.json'))).version;
const version = build(dist);
const newer = next && build(next);
assert.notEqual(version,newer);
let published = dist;
const prepare = (page, version) => page.evaluate(async version =>
  (await import('/updates.js')).prepareUpdate(version), version);
const meta = page => page.locator('meta[name=secretary-build]').getAttribute('content',{timeout:2000});
const browser = await chromium.launch({executablePath:'/usr/bin/chromium'});
let gateway;
const server = createServer((req, res) => {
  const {pathname} = new URL(req.url, 'http://localhost');
  res.setHeader('Cache-Control', 'no-store');
  const chat = pathname === '/' || pathname === '/hosted/chat';
  if (chat && gateway) return res.end(gateway);
  if (pathname === '/') return res.end('setup');
  const file = chat ? '/index.html' : pathname;
  if (!['/index.html','/sw.js','/build-version.json','/updates.js'].includes(file) && !file.startsWith('/assets/'))
    return res.writeHead(404).end();
  res.setHeader('Content-Type', {js:'text/javascript',css:'text/css',json:'application/json',html:'text/html'}[file.split('.').pop()]);
  res.end(readFileSync(file === '/updates.js' ? new URL('../src/updates.js', import.meta.url) : join(published,file)));
});
try {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext();
  const page = await context.newPage();
  let socket;
  await page.routeWebSocket('**/*', ws => {
    ws.onMessage(raw => ws.send(JSON.stringify({type:'reply',requestId:JSON.parse(raw).requestId,
      messages:[{cursor:2,kind:'agent',text:'Current account'}], queue:[], apps:[], notes:[], text:''})));
    socket = ws;
  });
  await page.goto(origin+'/hosted/chat?login');
  await page.waitForFunction(() => navigator.serviceWorker.controller?.scriptURL.endsWith('/sw.js?hosted'));
  await page.addInitScript(version => {
    const state = {replyHost:'old',selected:1,sessions:[{id:1,secretary:true,status:'idle',harness:'codex'}],
      history:[{cursor:1,kind:'agent',text:'Previous account'}],queue:[],draft:'Previous draft'};
    localStorage.setItem('last-chat',JSON.stringify(state));
    sessionStorage.setItem('secretary-update',JSON.stringify({version,time:Date.now(),state}));
  },version);
  for (const offline of [false,true]) {
    assert(await prepare(page,version));
    if (next) published = next;
    else gateway = 'next build';
    const other = await context.newPage();
    await other.goto(origin+'/hosted/chat?update='+version);
    if (next) {
      assert.equal(await meta(other),newer);
      assert(await prepare(other,newer));
    } else assert.equal(await other.locator('body').innerText(),gateway);
    await other.close();
    if (offline) await context.setOffline(true);
    socket = undefined;
    const loaded = page.waitForEvent('load', {timeout:5000});
    await page.evaluate(async version => {
      const url = new URL(location.href);
      url.searchParams.set('update',version);
      (await import('/updates.js')).switchDocument(window,url,()=>{});
    }, version);
    await loaded;
    assert.equal(await meta(page), version);
    published = dist;
    await context.setOffline(false);
    gateway = undefined;
    await page.locator('#message').waitFor({timeout:5000});
    async function check() {
      assert.doesNotMatch(await page.locator('body').innerText(),/Previous account/);
      assert.notEqual(await page.locator('#message').inputValue(),'Previous draft');
      assert(await page.evaluate(()=>!localStorage.getItem('last-chat') && !sessionStorage.getItem('secretary-update')));
    }
    await check();
    assert(socket);
    socket.send(JSON.stringify({type:'hello', replyHost:'new'}));
    socket.send(JSON.stringify({type:'sessions',sessions:[{id:1,secretary:true,status:'idle',harness:'codex'}]}));
    await page.getByText('Current account',{exact:true}).waitFor({timeout:5000});
    await check();
  }
  gateway = 'setup';
  for (const path of ['/', '/?login', '/?update='+version, '/hosted/chat?update='+version]) {
    await page.goto(origin+path);
    assert.equal(await page.locator('body').innerText(),'setup');
  }
  console.log('Hosted SW update and account switch OK');
} finally { server.close(); await browser.close(); }
