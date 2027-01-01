// Local Chromium, pipe transport, synthetic routes only.
import assert from 'node:assert/strict';
import {youtubeHistory} from '../../server/social/youtube.js';
const {chromium}=await import(process.env.PLAYWRIGHT || 'playwright-core');
const browser=await chromium.launch({executablePath:'/usr/bin/chromium',
  args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
try {
  const context=await browser.newContext({serviceWorkers:'block'});
  const other=await context.newPage();
  let html;
  await context.route('**/*',route=>route.request().url()==='https://www.youtube.com/feed/history'
    ? route.fulfill({contentType:'text/html',body:html}) : route.abort());
  const adapter=youtubeHistory({platform:'omarchy',purpose:'youtube-history',isolated:true,context});
  html='<ytd-masthead><a href="https://accounts.google.com/">Login</a></ytd-masthead>';
  assert.deepEqual(await adapter.connect(),{status:'login_required',count:0});
  const header='<ytd-masthead><button id="avatar-btn">Test</button></ytd-masthead>';
  const video='<ytd-video-renderer><a id="video-title" href="/watch?v=abcdefghijk&list=private">Fixture</a></ytd-video-renderer>';
  const feed=body=>header+video+'<ytd-browse page-subtype="history">'+body+'</ytd-browse>';
  html=feed(video+'<div hidden>'+video+'</div>'+video.replace('/watch','https://other.invalid/watch'));
  assert.deepEqual(await adapter.reconnect(),{status:'ready',count:1});
  assert.deepEqual(await adapter.read(),{status:'ready',items:[{id:'abcdefghijk',title:'Fixture'}]});
  html=feed('<ytd-message-renderer>Paused</ytd-message-renderer>');
  assert.deepEqual(await adapter.check(),{status:'empty_or_paused',count:0});
  await adapter.revoke();
  assert.equal((await adapter.read()).status,'disconnected');
  assert.deepEqual(context.pages(),[other]);
  console.log('PASS synthetic Chromium: signed out, reconnect, history only, hidden/offsite excluded, paused, revoke, unrelated tab preserved');
  await context.close();
} finally { await browser.close(); }
