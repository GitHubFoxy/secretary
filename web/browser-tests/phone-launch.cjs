// node browser-tests/phone-launch.cjs DIST [screenshot]
const {chromium} = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');
(async()=>{
  const browser = await chromium.launch({chromiumSandbox:true, executablePath:process.env.CHROMIUM || '/usr/bin/chromium'});
  try {
    const page = await browser.newPage({viewport:{width:360,height:844},serviceWorkers:'block',hasTouch:true});
    const requests = [];
    const frames = !!process.argv[5];
    let registrations = 0;
    await page.route('**/*', route=>{
      const {pathname} = new URL(route.request().url());
      return pathname === '/' || pathname.startsWith('/assets/') || pathname === '/build-version.json'
        ? route.fulfill({path:path.join(process.argv[2], pathname === '/' ? 'index.html' : pathname)})
        : route.fulfill({json:{}});
    });
    await page.routeWebSocket('**/*', socket=>{
      const emit = event=>socket.send(JSON.stringify(event));
      socket.onMessage(data=>{
        const msg=JSON.parse(data);
        if (msg.type==='send') {
          requests.push(msg);
          if (process.env.CHAT_ONLY) emit({type:'message',sessionId:msg.id,message:{
            kind:'user',text:msg.text,clientMessageId:msg.clientMessageId,cursor:requests.length
          }});
        }
        const grant=msg.type==='androidState' && msg.installed ? {registration:'test-'+ ++registrations} : {};
        emit({type:'reply',requestId:msg.requestId,messages:[],queue:[],...grant});
      });
      emit({type:'hello',androidControl:3,androidScreenshot:true,androidAllApps:true});
      emit({type:'sessions',sessions:[{id:1,secretary:true,internal:true,name:'Secretary',status:'idle',harness:'codex'}]});
    });
    await page.addInitScript((frames)=>{
      window.androidBridge={};
      const methods=['controlInfo','scanMenu','cancelMenu','disable','enable','addListener'].map(name=>({name,rtype:'promise'}));
      window.Capacitor={PluginHeaders:[{name:'AndroidActions',methods}],nativeCallback:()=>1,
        async nativePromise(_,method,options) {
          if(method==='controlInfo') return {allApps:true,menuScan:true,screenshot:frames};
          if(method==='scanMenu') {
            window.scans=(window.scans||0)+1;
            return window.scans===1
              ? {reason:'end',items:[{name:'Острые крылья',price:249},{name:'Сырный соус',price:39}]}
              : {reason:'capture_denied',items:[]};
          }
          if(method==='enable') return {...options,protocol:3,installed:['ru.kfc.kfc_delivery'],token:options.token};
        }};
    },frames);
    await page.goto('http://localhost/');
    if (process.env.CHAT_ONLY) {
      const field = page.locator('#message:not(:disabled)');
      const article = 'Статья об агентах. Управление задачами.\n\n' +
        'Проверь учебный пример. '.repeat(160) + '\n\nПосмотри цены Rostic’s на телефоне.';
      await field.fill(article);
      await page.getByRole('button',{name:'Отправить',exact:true}).click();
      const row = page.locator('[data-message]').filter({hasText:'Статья об агентах.'});
      await row.waitFor({timeout:5000});
      await page.waitForTimeout(500);
      assert.equal(requests.length,1);
      assert.equal(requests[0].text,article);
      assert.equal(requests[0].id,1);
      assert.equal(await row.count(),1);
      assert.equal(await row.getAttribute('data-message'),requests[0].clientMessageId);
      assert.ok(requests[0].clientMessageId);
      assert.equal(requests[0].androidRegistration,undefined);
      assert.equal(registrations,0);
      assert.equal(await field.inputValue(),'');
      assert.equal(await page.getByText('Управление телефоном',{exact:true}).count(),0);
      assert.equal(await page.evaluate(()=>window.scans||0),0);
      await page.getByLabel('Список сессий').click();
      await page.getByTitle('Настройки',{exact:true}).click();
      await page.getByText('Управление телефоном',{exact:true}).click();
      await page.getByRole('button',{name:'Прочитать меню с экрана'}).waitFor({timeout:5000});
      assert.equal(requests.length,1);
      console.log('Android bridge: article sent once, explicit controls available');
      return;
    }
    await page.locator('#message').fill('посмотри цены');
    await page.getByLabel('Список сессий').click();
    await page.getByTitle('Настройки',{exact:true}).click();
    await page.getByText('Управление телефоном',{exact:true}).click();
    if (frames) {
      await page.getByText('Показать меню модели').click();
      await page.getByRole('textbox',{name:'Просьба'}).waitFor();
      const launch = page.getByText('Запустить на телефоне',{exact:true});
      await launch.scrollIntoViewIfNeeded();
      await page.screenshot({path:process.argv[5]});
      await launch.click();
      await page.locator('#message').waitFor();
      await page.waitForTimeout(300);
      assert.equal(requests.length,1);
      assert.equal(requests[0].androidRegistration,'test-1');
      assert.match(requests[0].text,/Только чтение/);
      console.log('frame launch OK');
      return;
    }
    const scan=page.getByRole('button',{name:'Прочитать меню с экрана'});
    await scan.evaluate(button=>{button.click();button.click();});
    await page.getByText('Достигнут конец списка.').waitFor();
    assert.equal(await page.evaluate(()=>window.scans),1);
    await page.getByText('Острое с сырным соусом от 288 ₽').waitFor();
    await page.getByText('249 ₽').waitFor();
    await page.getByText('Сырный соус').scrollIntoViewIfNeeded();
    if(process.argv[4]) await page.screenshot({path:process.argv[4]});
    await scan.click();
    await page.getByText(/Android запретил снимок/).waitFor();
    assert.equal(await page.getByText('249 ₽').count(),0);
    assert.equal(requests.length,0);
    const choose=page.getByRole('button',{name:'Выбрать приложения'});
    await choose.click();
    const field=page.getByRole('textbox',{name:'Просьба'});
    await field.waitFor();
    assert.equal(await field.inputValue(),'посмотри цены');
    const start=page.getByRole('button',{name:'Запустить на телефоне'});
    await field.fill('дал');
    assert(await start.isDisabled());
    await field.fill('старая просьба');
    await page.getByRole('button',{name:'Стоп',exact:true}).click();
    await choose.click();
    await field.waitFor();
    assert.equal(await field.inputValue(),'посмотри цены');
    assert.equal(requests.length,0);
    await start.scrollIntoViewIfNeeded();
    if(process.argv[3]) await page.screenshot({path:process.argv[3]});
    await start.evaluate(button=>{button.click();button.click();});
    await page.locator('#message').waitFor();
    await page.waitForTimeout(300);
    assert.equal(requests.length,1);
    assert.equal(requests[0].androidRegistration,'test-2');
    assert.equal(requests[0].text,'На моём телефоне · Rostic’s (ru.kfc.kfc_delivery)\nпосмотри цены');
    console.log('phone launch OK');
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
