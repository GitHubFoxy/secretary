// node browser-tests/receipt-recovery.cjs DIST /path/to/chromium SHOTS
const {chromium} = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const [, , dist, executablePath, shots] = process.argv;
const origin='https://fixture.invalid';

(async()=>{
  fs.mkdirSync(shots,{recursive:true});
  const browser=await chromium.launch({executablePath,args:['--disable-dev-shm-usage']});
  let lateReply, hold=false;
  const nextWrite=Promise.withResolvers();
  const sent=[], checks=[], clients=new Map(), history=[];
  const png=fs.readFileSync(path.join(dist,'icon-192.png'));
  const emit=(ws,msg)=>ws.send(JSON.stringify(msg));
  const publish=message=>{
    for(const ws of clients.values()) emit(ws,{type:'message',sessionId:1,message});
  };
  async function client(name,width) {
    const mobile=width<600;
    const page=await browser.newPage({viewport:{width,height:820},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
    page.setDefaultTimeout(25000);
    await page.addInitScript(()=>{
      const later=window.setTimeout.bind(window);
      window.setTimeout=(fn,ms,...args)=>later(fn,window.fastAck && ms===30000?250:ms,...args);
    });
    await page.route('**/*',route=>{
      const req=route.request(), url=new URL(req.url());
      if(url.origin!==origin) return route.abort();
      if(url.pathname==='/files') {
        if(req.method()==='HEAD') return route.fulfill({status:204});
        return route.fulfill({json:{file:true,id:req.headers()['x-upload-id'],name:url.searchParams.get('name'),size:png.length,type:'image/png'}});
      }
      if(url.pathname.startsWith('/files/')) return route.fulfill({body:png,contentType:'image/png'});
      const asset=path.join(dist,url.pathname==='/'?'index.html':url.pathname);
      return fs.existsSync(asset)?route.fulfill({path:asset}):route.fulfill({json:{}});
    });
    await page.routeWebSocket('**/*',ws=>{
      clients.set(name,ws);
      ws.onMessage(data=>{
        const cmd=JSON.parse(data);
        if(cmd.type==='send'){
          sent.push(cmd);
          if (sent.length===6) nextWrite.resolve();
          const m={kind:cmd.files.length?'user':'uncertain',clientMessageId:cmd.clientMessageId,
            text:cmd.text,images:cmd.images,files:cmd.files,hostReceived:true,cursor:history.length+1};
          history.push(m);
          if (sent.length>2) {
            m.kind='user';
            if (sent.length===5) return; // Stay online, no broadcast or send reply.
            if (sent.length===3) {
              hold=true;
              lateReply=()=>{hold=false;emit(ws,{type:'reply',requestId:cmd.requestId});};
            } else publish(m);
            return;
          }
          clients.delete(name);
          publish(m);
          return ws.close({code:1011});
        }
        if(cmd.type==='messageReceipt') {
          checks.push(cmd.clientMessageId);
          // The next send must reach the socket even if the first probe stalls.
          if (cmd.clientMessageId===sent[4]?.clientMessageId)
            return nextWrite.promise.then(()=>emit(ws,{type:'reply',requestId:cmd.requestId,received:true}));
          if (hold) return emit(ws,{type:'error',requestId:cmd.requestId,message:'offline'});
        }
        emit(ws,{type:'reply',requestId:cmd.requestId,...(cmd.type==='read'?{messages:history,queue:[],hasMore:false}:
          cmd.type==='messageReceipt'?{received:history.some(m=>m.clientMessageId===cmd.clientMessageId)}:{text:''})});
      });
      emit(ws,{type:'hello',replyHost:'test',replyCursor:0,uploadScope:name,messageReceipts:1,receiptLookup:1,idempotentChat:1,optimisticMessages:1});
      emit(ws,{type:'sessions',sessions:[{id:1,secretary:true,name:'Тестовый чат',harness:'codex',status:'idle'}]});
    });
    await page.goto(origin);
    await page.getByRole('button',{name:'Прикрепить',exact:true}).waitFor();
    return page;
  }
  try {
    const pc=await client('desktop',1240), phone=await client('mobile',390);
    const input=page=>page.locator('textarea:visible').first();
    const send=async(page,text)=>{
      await input(page).fill(text);
      await page.getByRole('button',{name:'Отправить',exact:true}).click();
    };
    await send(pc,'Добавь в план проверку уведомлений');
    for(const page of [phone,pc]) await page.getByText(/Host принял/).waitFor();
    await input(pc).fill('Черновик следующего сообщения');
    await phone.getByRole('button',{name:'Прикрепить',exact:true}).tap();
    await phone.locator('input[accept="image/*,video/*"]').setInputFiles([1,2,3].map(n=>({name:'test'+n+'.png',mimeType:'image/png',buffer:png})));
    await send(phone,'Три тестовых изображения');
    const capture=async(tag)=>{
      for(const [key,page] of [['pc',pc],['phone',phone]]) {
        await page.getByText('Три тестовых изображения',{exact:true}).waitFor();
        await page.screenshot({path:path.join(shots,key+'-'+tag+'.png')});
      }
    };
    await phone.waitForFunction(()=>!document.body.innerText.includes('Жду подтверждения'));
    await capture('unknown');
    history[0]={...history[0],agentReceived:true};
    publish(history[0]);
    for(const page of [phone,pc]) await page.getByText('Исполнитель подтвердил приём').waitFor();
    await phone.reload();
    await phone.getByText('Исполнитель подтвердил приём').waitFor();
    await capture('late');
    assert.equal(await input(pc).inputValue(),'Черновик следующего сообщения');
    assert.deepEqual(sent.map(c=>c.files.length),[0,3]);
    assert.deepEqual(checks,sent.map(c=>c.clientMessageId));
    // Only shorten the WS timeout after the PNG workers have finished.
    for (const page of [phone,pc]) await page.evaluate(()=>{window.fastAck=true;});
    await send(pc,'Проверка квитанции');
    const status=pc.getByText('Проверяю приём на Host…');
    await status.waitFor();
    assert.equal(await pc.getByRole('button',{name:'Повторить',exact:true}).count(),0);
    await pc.screenshot({path:path.join(shots,'pc-checking.png')});
    lateReply();
    await status.waitFor({state:'hidden'});
    await pc.getByText('Проверка квитанции',{exact:true}).waitFor();
    await send(phone,'История раньше подтверждения');
    await pc.getByText('История раньше подтверждения',{exact:true}).waitFor();
    await phone.waitForTimeout(600);
    assert.equal(await phone.getByText('История раньше подтверждения',{exact:true}).count(),1);
    await pc.screenshot({path:path.join(shots,'pc-recovered.png')});
    await phone.screenshot({path:path.join(shots,'phone-recovered.png')});
    assert.equal(sent.length,4);
    const originalSocket=clients.get('desktop');
    await pc.evaluate(()=>{window.fastAck=false;});
    await send(pc,'Первое без ответа WS');
    await send(pc,'Следующее в том же чате');
    await phone.getByText('Следующее в том же чате',{exact:true}).waitFor({timeout:15000});
    assert.equal(clients.get('desktop'),originalSocket);
    assert.equal(sent.length,6);
    await pc.waitForFunction(id=>!Object.keys(localStorage).some(key=>
      key.startsWith('delivery-check:') && key.endsWith(':'+id)),sent[4].clientMessageId);
    assert.ok(checks.includes(sent[4].clientMessageId));
    assert.equal(sent.length,6);
    console.log('OK: 2 clients, 6 sends, 3 PNG, draft retained, late ACK, history before ACK, open WS recovery');
  } finally {await browser.close();}
})();
