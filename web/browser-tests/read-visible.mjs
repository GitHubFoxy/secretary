// Из web в изолированном архиве: node browser-tests/read-visible.mjs
import assert from 'node:assert/strict';
import { build } from 'vite';
import { chromium } from 'playwright-core';

const { output } = await build({
  configLoader:'runner',
  logLevel:'error',
  plugins:[{
    name:'read-visible',
    transformIndexHtml:{order:'pre', handler:() => `<body style="display:flex;flex-direction:column;height:100vh">
      <script type="module">
        import { mount } from 'svelte';
        import MessageList from '/src/components/MessageList.svelte';
        import '/src/app.css';
        window.seen = [];
        import { props } from '/browser-tests/props.svelte.js'; window.props = props;
        props.onseen = (...args) => seen.push(args);
        window.list = mount(MessageList, {target:document.body, props});
      </script></body>`},
    resolveId(id) { if (id === '/browser-tests/props.svelte.js') return id; },
    load(id) {
      if (id === '/browser-tests/props.svelte.js') return `
        export const props = $state({sessionId:7, connected:false, historyLoaded:true, bottomInset:100,
          messages:[{key:'a',kind:'agent',cursor:1,text:'Начало'},
            {key:'b',kind:'user',text:'строка\\n'.repeat(100),images:[]},
            {key:'c',kind:'agent',cursor:2,text:'Ответ'}]});`;
    },
  }],
  build:{write:false},
});
const browser = await chromium.launch({headless:false, executablePath:'/usr/bin/chromium'});
try {
  const context = await browser.newContext();
  await context.route('**/*', route => {
    const file = output.find(f => '/' + f.fileName === new URL(route.request().url()).pathname);
    if (!file) return route.abort();
    return route.fulfill({body:file.code ?? file.source, contentType:file.type === 'chunk' ? 'text/javascript' :
      file.fileName.endsWith('.css') ? 'text/css' : 'text/html'});
  });
  const page = await context.newPage();
  page.on('pageerror', console.error);
  page.setDefaultTimeout(4000);
  const other = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await page.goto('http://localhost/index.html');
  // Playwright по умолчанию имитирует фокус даже в соседней вкладке.
  await other.bringToFront();
  await cdp.send('Emulation.setFocusEmulationEnabled', {enabled:false});
  await page.evaluate(() => props.connected = true);
  assert.equal(await page.evaluate(() => document.hasFocus()), false);
  const check = async expected => {
    await page.waitForTimeout(800);
    assert.deepEqual(await page.evaluate(() => window.seen), expected);
  };
  await check([]);
  await page.bringToFront();
  await page.evaluate(() => list.restorePosition({top:0}));
  await check([[1,7]]);
  await page.evaluate(() => {
    window.box = document.querySelector('[aria-live="polite"]');
    box.scrollTop = box.scrollHeight;
  });
  await page.waitForTimeout(100);
  await page.evaluate(() => box.scrollTop = 500);
  await check([[1,7]]);
  await page.evaluate(() => {
    window.dialog = document.body.appendChild(document.createElement('dialog'));
    dialog.showModal();
    box.scrollTop = box.scrollHeight;
  });
  await check([[1,7]]);
  await page.evaluate(() => dialog.remove());
  await check([[1,7],[2,7]]);
  await page.evaluate(() => {
    seen.length = 0;
    props.connected = false;
    props.sessionId = 8;
    props.messages[2].text = 'Длинный ответ\n'.repeat(200);
  });
  await check([]);
  await page.evaluate(() => props.connected = true);
  await check([[2,8]]);
  await page.evaluate(() => {
    seen.length = 0;
    props.connected = false;
  });
  await page.evaluate(() => {
    props.messages[2].text = 'Короткий ответ';
    props.connected = true;
    window.cover = document.body.appendChild(document.createElement('div'));
    cover.style = 'position:fixed;inset:0;background:white';
  });
  await check([]);
  await page.evaluate(() => {
    cover.remove();
    box.scrollTop -= 80;
  });
  await check([]);
  await page.evaluate(() => box.scrollTop = box.scrollHeight);
  await check([[2,8]]);
  await page.evaluate(() => {
    seen.length = 0;
    props.sessionId = 9;
    props.messages = [{key:'x',kind:'agent',cursor:33,text:'Прежний чат'}];
  });
  await page.waitForTimeout(100);
  await page.evaluate(() => {
    props.sessionId = 10;
    props.messages = [{key:'y',kind:'agent',cursor:34,text:'Другой чат'}];
  });
  await check([[34,10]]);
  console.log('OK');
} finally {
  await browser.close();
}
