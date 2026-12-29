// node browser-tests/upload-recovery.cjs DIST /path/to/chromium
const {chromium} = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const [, , dist, executablePath, scenario, shot] = process.argv;

(async () => {
  const browser = await chromium.launch({executablePath, args:['--disable-dev-shm-usage']});
  try {
    const page = await browser.newPage({viewport:{width:360,height:800}, isMobile:true, hasTouch:true, serviceWorkers:'block'});
    page.setDefaultTimeout(10000);
    const origin = 'https://fixture.invalid';
    const png = fs.readFileSync(path.join(dist,'icon-512.png'));
    const files = new Map(), posts = [], messages = [];
    await page.route('**/*', route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/files') {
        if (request.method()==='HEAD') return route.fulfill({status:204});
        const key = request.headers()['x-upload-id'];
        const name = url.searchParams.get('name');
        assert.ok(key);
        posts.push(name);
        console.log('POST', name, key, request.headers()['x-upload-scope'],Date.now());
        if (scenario==='503' && name==='b.png' && posts.filter(n=>n===name).length===1)
          return route.fulfill({status:503,headers:{'Retry-After':'1'}});
        files.set(key,{file:true,id:key,name,size:png.length,type:'image/png'});
        if (scenario!=='503' && name==='b.png' && posts.filter(n=>n===name).length<=2) return route.abort('connectionreset');
        return route.fulfill({json:files.get(key)});
      }
      const asset = path.join(dist,url.pathname==='/'?'index.html':url.pathname);
      return fs.existsSync(asset) ? route.fulfill({path:asset}) : route.fulfill({json:{}});
    });
    await page.routeWebSocket('**/*', ws => {
      const emit = obj=>ws.send(JSON.stringify(obj));
      ws.onMessage(data=>{
        const cmd = JSON.parse(data);
        if (cmd.type==='send') { messages.push(cmd); console.log('send',cmd.clientMessageId); }
        emit({type:'reply',requestId:cmd.requestId,...(cmd.type==='read'?{messages:[],queue:[],hasMore:false}:{text:''})});
      });
      emit({type:'hello',replyHost:'test',replyCursor:0,uploadScope:'fixture',messageReceipts:1});
      emit({type:'sessions',sessions:[{id:1,secretary:true,harness:'codex',status:'idle'}]});
    });
    await page.goto(origin);
    await page.getByRole('button',{name:'Прикрепить',exact:true}).tap();
    await page.locator('input[accept="image/*,video/*"]').setInputFiles(['a.png','b.png'].map(name=>({name,mimeType:'image/png',buffer:png})));
    await page.locator('textarea:visible').first().fill('Подпись');
    await page.getByRole('button',{name:'Отправить',exact:true}).tap();
    const input=page.locator('textarea:visible').first();
    if (scenario==='503') {
      await input.fill('Следующий черновик');
      await Promise.race([page.getByText(/Не удалось загрузить b.png/).waitFor(),
        page.getByText('Подпись',{exact:true}).waitFor({state:'hidden'})]);
      if (shot) await page.screenshot({path:shot});
      assert.equal(await input.inputValue(),'Следующий черновик');
      assert.equal(messages.length,1);
    } else {
      await page.getByText(/Не удалось загрузить b.png/).waitFor();
      assert.equal(messages.length,0);
      await page.getByRole('button',{name:'Повторить',exact:true}).tap();
      await page.getByText(/Не удалось загрузить b.png/).waitFor({state:'hidden'});
    }
    await page.getByText('Подпись',{exact:true}).waitFor({state:'hidden'});
    assert.equal(messages.length,1);
    assert.equal(messages[0].id,1);
    assert.equal(messages[0].text,'Подпись');
    assert.deepEqual(messages[0].files.map(file=>file.name),['a.png','b.png']);
    assert.equal(files.size,2);
    assert.equal(posts.length,scenario==='503'?3:4);
    console.log('OK',posts,messages.length);
  } finally { await browser.close(); }
})();
