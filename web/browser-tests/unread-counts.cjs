// node unread-counts.cjs DIST
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright-core');

(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM || '/usr/bin/chromium'});
  try {
    const context = await browser.newContext({serviceWorkers:'block'});
    const sessions = [
      {id:1, secretary:true, internal:true, name:'Secretary', harness:'codex', status:'idle'},
      {id:2, name:'Проект', harness:'codex', status:'idle'},
    ];
    const sockets = [];
    await context.route('**/*', route => {
      const {pathname} = new URL(route.request().url());
      if (pathname !== '/' && !pathname.startsWith('/assets/') && pathname !== '/build-version.json') return route.fulfill({json:{}});
      return route.fulfill({path:path.join(process.argv[2], pathname === '/' ? 'index.html' : pathname)});
    });
    let counts = {1:2,2:1};
    const update = socket => socket.send(JSON.stringify({type:'unreadCounts',counts}));
    await context.routeWebSocket('**/ws', socket => {
      sockets.push(socket);
      socket.onMessage(data => {
        const {requestId} = JSON.parse(data);
        socket.send(JSON.stringify({type:'reply',requestId,text:'',messages:[],queue:[],hasMore:false}));
      });
      socket.send(JSON.stringify({type:'hello', replyHost:'primary', replyCursor:8, readSync:true}));
      update(socket);
      socket.send(JSON.stringify({type:'sessions',sessions}));
    });
    const pages = [];
    for (const width of [320,1280]) {
      const page = await context.newPage();
      pages.push(page);
      page.setDefaultTimeout(4000);
      await page.setViewportSize({width,height:700});
      await page.goto('http://localhost/');
      const menu = page.getByRole('button',{name:'Список сессий'});
      await menu.getByText('3',{exact:true}).waitFor();
      await menu.click();
      await page.locator('aside [aria-label="Непрочитанные ответы: 2"]').waitFor();
      await page.locator('aside [aria-label="Непрочитанные ответы: 1"]').waitFor();
    }
    counts = {2:1};
    sockets.forEach(update);
    sockets.forEach(update);
    for (const page of pages) {
      await page.getByRole('button',{name:'Список сессий'}).getByText('1',{exact:true}).waitFor();
      assert.equal(await page.locator('aside [aria-label^="Непрочитанные ответы"]').count(),1);
    }
    counts = {};
    sockets.forEach(update);
    for (const page of pages) {
      await page.locator('aside [aria-label^="Непрочитанные ответы"]').waitFor({state:'detached'});
      assert.equal(await page.locator('header [title^="Непрочитанные ответы"]').count(),0);
    }
    console.log('320/1280 OK');
  } finally { await browser.close(); }
})();
