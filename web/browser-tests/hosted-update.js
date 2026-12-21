// Run against VITE_HOSTED=1. The gateway may hand the same tab to another account.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const dist = process.argv[2];
const {version} = JSON.parse(readFileSync(join(dist,'build-version.json')));
const browser = await chromium.launch({executablePath:'/usr/bin/chromium'});
try {
  const page = await browser.newPage({serviceWorkers:'block'});
  const socket = Promise.withResolvers();
  await page.routeWebSocket('**/*', ws => {
    ws.onMessage(raw => ws.send(JSON.stringify({type:'reply',requestId:JSON.parse(raw).requestId,
      messages:[{cursor:2,kind:'agent',text:'Current account'}], queue:[], apps:[], notes:[], text:''})));
    socket.resolve(ws);
  });
  await page.route('**/*', route => {
    const {pathname} = new URL(route.request().url());
    if (pathname === '/' || pathname.startsWith('/assets/'))
      return route.fulfill({path:join(dist,pathname === '/' ? 'index.html' : pathname)});
    return route.fulfill({json:{}});
  });
  await page.addInitScript(version => {
    const state = {replyHost:'old',selected:1,sessions:[{id:1,secretary:true,status:'idle',harness:'codex'}],
      history:[{cursor:1,kind:'agent',text:'Previous account'}],queue:[],draft:'Previous draft'};
    localStorage.setItem('last-chat',JSON.stringify(state));
    sessionStorage.setItem('secretary-update',JSON.stringify({version,time:Date.now(),state}));
  },version);
  await page.goto('https://host.test/?update='+version);
  const ws = await socket.promise;
  await page.locator('#message').waitFor({timeout:5000});
  async function check() {
    assert.doesNotMatch(await page.locator('body').innerText(),/Previous account/);
    assert.notEqual(await page.locator('#message').inputValue(),'Previous draft');
    assert(await page.evaluate(()=>!localStorage.getItem('last-chat') && !sessionStorage.getItem('secretary-update')));
  }
  await check();
  ws.send(JSON.stringify({type:'hello', replyHost:'new'}));
  ws.send(JSON.stringify({type:'sessions',sessions:[{id:1,secretary:true,status:'idle',harness:'codex'}]}));
  await page.getByText('Current account',{exact:true}).waitFor({timeout:5000});
  await check();
  console.log('Hosted account switch OK');
} finally { await browser.close(); }
