// node unread-counts.cjs DIST
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright-core');

(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM || '/usr/bin/chromium'});
  try {
    const context = await browser.newContext({serviceWorkers:'block'});
    await context.addInitScript(() => {
      localStorage.setItem('browser-notifications','true');
      window.cards = [];
      window.Notification = class {
        static permission = 'granted';
        constructor(_, {tag}) { window.cards.push(tag); }
        close() {}
      };
    });
    const sessions = [
      {id:1, secretary:true, internal:true, name:'Secretary', harness:'codex', status:'idle'},
      {id:2, name:'Проект', harness:'codex', status:'idle'},
      {id:3, parent_id:2, name:'Исполнитель', harness:'codex', status:'idle'},
    ];
    const sockets = [];
    await context.route('**/*', route => {
      const {pathname} = new URL(route.request().url());
      if (pathname !== '/' && !pathname.startsWith('/assets/') && pathname !== '/build-version.json') return route.fulfill({json:{}});
      return route.fulfill({path:path.join(process.argv[2], pathname === '/' ? 'index.html' : pathname)});
    });
    let counts = {1:2,3:1};
    const update = socket => socket.send(JSON.stringify({type:'unreadCounts',counts}));
    await context.routeWebSocket('**/ws', socket => {
      sockets.push(socket);
      socket.onMessage(data => {
        const {requestId,type} = JSON.parse(data);
        if (type === 'replyWatermark') return socket.send(JSON.stringify({type:'reply',requestId,replyHost:'primary',replyCursor:10}));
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
      await page.getByRole('button',{name:'Показать Workers: 1'}).click();
      await page.locator('aside a').filter({hasText:'Исполнитель'}).locator('[aria-label="Непрочитанные ответы: 1"]').waitFor();
      await page.getByRole('button',{name:'Свернуть Workers: 1'}).click();
      sockets.at(-1).send(JSON.stringify({type:'secretary_reply',cursor:10,text:'Тест'}));
      if (width === 320) await page.waitForFunction(()=>window.cards.length===1);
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
    sockets[1].send(JSON.stringify({type:'secretary_reply',cursor:11,text:'Следующий ответ'}));
    await pages[1].waitForFunction(()=>window.cards.includes('secretary-reply:primary:11'));
    assert.deepEqual((await Promise.all(pages.map(page=>page.evaluate(()=>window.cards)))).flat(),['secretary-reply:primary:10','secretary-reply:primary:11']);
    console.log('320/1280 OK');
  } finally { await browser.close(); }
})();
