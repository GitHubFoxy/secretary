// node unread-counts.cjs DIST
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright-core');

(async () => {
  const browser = await chromium.launch({chromiumSandbox:true, executablePath:process.env.CHROMIUM || '/usr/bin/chromium'});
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
      {id:4, name:'Архив', hidden:true, harness:'codex', status:'idle'},
      {id:3, parent_id:2, name:'Исполнитель', harness:'codex', status:'idle'},
    ];
    const sockets = [];
    await context.route('**/*', route => {
      const {pathname} = new URL(route.request().url());
      if (pathname !== '/' && !pathname.startsWith('/assets/') && pathname !== '/build-version.json') return route.fulfill({json:{}});
      return route.fulfill({path:path.join(process.argv[2], pathname === '/' ? 'index.html' : pathname)});
    });
    let counts = {1:12,2:15,3:99,4:7};
    const update = socket => socket.send(JSON.stringify({type:'unreadCounts',counts}));
    await context.routeWebSocket('**/ws', socket => {
      sockets.push(socket);
      socket.onMessage(data => {
        const {requestId,type} = JSON.parse(data);
        if (type === 'notes') return socket.send(JSON.stringify({type:'reply',requestId,count:6,notes:[]}));
        if (type === 'replyWatermark') return socket.send(JSON.stringify({type:'reply',requestId,replyHost:'primary',replyCursor:10}));
        socket.send(JSON.stringify({type:'reply',requestId,text:'',messages:[],queue:[],hasMore:false}));
      });
      socket.send(JSON.stringify({type:'hello', replyHost:'primary', replyCursor:8, readSync:true}));
      update(socket);
      socket.send(JSON.stringify({type:'sessions',sessions}));
    });
    const pages = [];
    async function check(page) {
      const menu = page.getByRole('button',{name:'Список сессий'});
      assert.equal((await menu.textContent()).trim(), '');
      assert.equal(await page.locator('header [title^="Непрочитанные ответы"],aside [aria-label^="Непрочитанные ответы"]').count(),0);
      assert.equal(await page.locator('aside').getByText(/^(12|15|99|99[+]|7)$/).count(),0);
      await page.getByRole('button',{name:'Заметки: 6'}).waitFor();
    }
    for (const width of [320,360,1280]) {
      const page = await context.newPage();
      pages.push(page);
      page.setDefaultTimeout(5000);
      await page.setViewportSize({width,height:700});
      await page.goto('http://localhost/');
      await page.getByRole('button',{name:'Список сессий'}).click();
      await page.getByText('Скрытые · 1',{exact:true}).waitFor();
      const expand = page.getByRole('button',{name:'Показать Workers: 1'});
      await expand.locator('svg').waitFor();
      assert.equal((await expand.textContent()).trim(),'1');
      await check(page);
      await expand.click();
      await page.locator('aside a').filter({hasText:'Исполнитель'}).locator('[title="свободен"]').waitFor();
      await check(page);
      if (process.env.SHOTS) await page.screenshot({path:path.join(process.env.SHOTS,width+'.png')});
      await page.getByRole('button',{name:'Свернуть Workers: 1'}).click();
      sockets.at(-1).send(JSON.stringify({type:'secretary_reply',cursor:10,text:'Тест'}));
      if (width === 320) await page.waitForFunction(()=>window.cards.length===1);
    }
    for (const next of [{2:1},{}]) {
      counts = next;
      const name = counts[2] ? 'Обновление' : 'Прочитано';
      for (const socket of sockets) {
        update(socket);
        update(socket);
        socket.send(JSON.stringify({type:'sessions',sessions:sessions.map(s=>s.id===2 ? {...s,name} : s)}));
      }
      for (const page of pages) {
        await page.locator('aside').getByText(name,{exact:true}).waitFor();
        await check(page);
      }
    }
    sockets.at(-1).send(JSON.stringify({type:'secretary_reply',cursor:11,text:'Следующий ответ'}));
    await pages.at(-1).waitForFunction(()=>window.cards.includes('secretary-reply:primary:11'));
    assert.deepEqual((await Promise.all(pages.map(page=>page.evaluate(()=>window.cards)))).flat(),['secretary-reply:primary:10','secretary-reply:primary:11']);
    console.log('320/360/1280 OK');
  } finally { await browser.close(); }
})();
