const {chromium} = require('playwright-core');
const path = require('node:path');
const assert = require('node:assert/strict');

(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM, chromiumSandbox:true});
  try {
    for (const [width,clean,artifact,id] of [[1280,true,true,23],[360,true,true,23],[360,false,true,23],[1280,false,true,23],[1280,false,true,42],[360,true,false,78],[1280,false,false,54],[360,false,true,65]]) {
      const page = await browser.newPage({viewport:{width,height:800},serviceWorkers:'block',hasTouch:width===360});
      page.setDefaultTimeout(5000);
      if (width===360) await page.addInitScript(()=>{ window.androidBridge={}; });
      const requests = [];
      const text = 'Поручение №123. Проверки не подтвердили результат. Автоповторы остановлены. Подробности в чате №'+id+'.';
      const notice = artifact ? {kind:'artifact',title:text,id:'test',version:1,cleanVisible:true}
        : {kind:'agent',text,cleanVisible:true};
      const root = {id:1,secretary:true,internal:true,name:'Secretary',status:'idle',harness:'codex'};
      const target = {id,name:'Демо',status:'idle',harness:'codex'};
      let list, live, stored = id !== 23;
      await page.route('**/*',route=>{
        const {pathname} = new URL(route.request().url());
        return pathname==='/' || pathname.startsWith('/assets/')
          ? route.fulfill({path:path.join(process.argv[2],pathname==='/'?'index.html':pathname)})
          : route.fulfill({json:{}});
      });
      await page.routeWebSocket('**/ws',socket=>{
        const emit = e=>socket.send(JSON.stringify(e));
        live = () => {
          stored = true;
          emit({type:'message',sessionId:1,message:{...notice,cursor:1}});
        };
        list = sessions=>emit({type:'sessions',sessions:[root,...sessions]});
        socket.onMessage(data=>{
          const c=JSON.parse(data);
          requests.push(c);
          const m=c.id===id ? {kind:'agent',text:'Целевой чат'} : notice;
          emit({type:'reply',requestId:c.requestId,messages:stored ? [{...m,cursor:1}] : [],text:'',queue:[],hasMore:false});
        });
        emit({type:'hello',experimentalMode:clean});
        list([target]);
      });
      await page.goto('http://localhost/');
      const button=page.getByRole('button',{name:'Открыть чат №'+id+' Демо'});
      if (!stored) {
        await page.locator('#message').waitFor();
        live();
        await button.waitFor();
        await page.reload();
      }
      await button.waitFor();
      assert.equal(await button.count(),1);
      for (const sessions of [[],[{...target,hidden:true}],[{...target,internal:true}]]) {
        list(sessions);
        await button.waitFor({state:'detached'});
        await page.getByText(text,{exact:true}).first().waitFor();
        list([target]);
        await button.waitFor();
      }
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
      if(width===360) await button.tap(); else await button.click();
      await page.getByText('Целевой чат').waitFor();
      assert.equal(requests.filter(c=>c.type==='read' && c.id===id).length,1);
      assert.equal(requests.some(c=>/send|retry|resume|interrupt|artifact/i.test(c.type)),false);
      console.log('PASS', {width,clean,artifact,id});
      await page.close();
    }
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
