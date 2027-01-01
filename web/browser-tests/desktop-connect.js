// node browser-tests/desktop-connect.js DIST (NODE_SHOTS optional)
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({executablePath:'/usr/bin/chromium', args:['--disable-background-networking']});
try {
  for (const width of [320,390,1280]) await check(width);
} finally { await browser.close(); }

async function check(width) {
  const page = await browser.newPage({offline:true,serviceWorkers:'block',hasTouch:width<600,
    viewport:{width,height:width===320 ? 640 : 840}});
  page.setDefaultTimeout(5000);
  const errors=[], commands=[];
  page.on('pageerror',e=>errors.push(e.message));
  const mac={id:'mac',name:'Studio',platform:'darwin',online:true,harnesses:['codex'],home:'/test'};
  const device={id:'desk',name:'Atlas',mode:'desktop',platform:width===390?'win32':'linux',online:true,harnesses:[],
    desktop:{session:'first',capability:'workspaceProbe',allowed:false}};
  let socket, feature=1, devices=[], delay=false, confirmed=true;
  const emit=msg=>socket.send(JSON.stringify(msg));
  const sync=()=>emit({type:'nodes',nodes:[mac,...devices]});
  const reply=(cmd,data)=>emit({type:'reply',requestId:cmd.requestId,...data});
  await page.addInitScript(()=>{
    const later=window.setTimeout.bind(window);
    window.setTimeout=(fn,ms,...args)=>later(fn,window.fastTimeout && ms===15000 ? 120 : ms,...args);
  });
  await page.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin!=='https://host.test') return route.abort();
    return url.pathname==='/' || url.pathname.startsWith('/assets/')
      ? route.fulfill({path:join(process.argv[2],url.pathname==='/'?'index.html':url.pathname)})
      : route.fulfill({json:{}});
  });
  await page.routeWebSocket('**/*',ws=>{
    socket=ws;
    ws.onMessage(raw=>{
      const cmd=JSON.parse(raw);
      if (/^(desktop|pair|revoke)/.test(cmd.type)) commands.push(cmd);
      switch(cmd.type) {
        case 'pairNode': case 'pairDesktopNode':
          return reply(cmd,{code:'test-only-pair-code',expiresAt:Date.now()+600000});
        case 'desktopProbe': case 'desktopStop':
          if(!delay) reply(cmd,{confirmed});
          return;
        case 'desktopAudit': return reply(cmd,{events:['probeConfirmed','allowed','connectedDenied','paired'].map((event,i)=>({event,at:1800000000000-i*60000}))});
        default: reply(cmd,{messages:[],queue:[],text:''});
      }
    });
    emit({type:'hello',desktopNode:feature,replyHost:'test'});
    emit({type:'sessions',sessions:[{id:1,secretary:true,harness:'codex',status:'idle'}]});
    sync();
  });
  const button=name=>page.getByRole('button',{name,exact:true});
  const shot=async label=>{
    await page.mouse.move(0,0);
    assert(await page.evaluate(()=>[document.documentElement,...document.querySelectorAll('article')].every(e=>e.scrollWidth<=e.clientWidth)));
    if (process.env.NODE_SHOTS) await page.screenshot({path:join(process.env.NODE_SHOTS,label+'-'+width+'.png')});
  };
  await page.goto('https://host.test/');
  devices=[device];
  sync();
  await button('Настройки сессии').click();
  await button('Новый тред').click();
  const picker=page.getByRole('combobox',{name:'Машина'});
  await picker.waitFor();
  assert.match(await picker.innerText(),/Studio/);
  assert.doesNotMatch(await picker.innerText(),/Atlas/);
  devices=[];
  await page.reload();
  await button('Список сессий').click();
  await page.getByTitle('Настройки',{exact:true}).click();
  await page.getByRole('button',{name:/Устройства и подключения/}).click();
  await button('Desktop').click();
  await page.getByLabel('Название машины').fill('Atlas');
  await shot('setup');
  await button('Получить код Desktop').click();
  const code=page.getByText('test-only-pair-code',{exact:true});
  await code.waitFor();
  assert.equal(commands[0].type,'pairDesktopNode');
  assert.equal(commands[0].name,device.name);
  assert(!page.url().includes('test-only-pair-code'));
  assert(!await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage]).includes('test-only-pair-code')));
  await code.evaluate(el=>el.parentElement.scrollIntoView({block:'center'}));
  await shot('pair');
  devices=[device];
  sync();
  await code.waitFor({state:'hidden'});
  const card=page.getByRole('article',{name:'Desktop · Atlas'});
  await card.waitFor();
  assert.equal(await page.getByText('Atlas',{exact:true}).count(),1);
  assert.equal(await page.getByText(/Нет агентов|Создать тред на Atlas/).count(),0);
  await button('Создать тред на Studio').waitFor();
  const probe=button('Проверить'),stop=button('Остановить');
  assert(await probe.isDisabled());
  assert(await stop.isEnabled());
  await card.getByText('Управление на компьютере').click();
  await card.getByText(/allow https:\/\/host.test/).waitFor();
  await card.scrollIntoViewIfNeeded();
  await shot('permission');
  await card.getByText('Управление на компьютере').click();
  device.desktop.allowed=true;
  sync();
  delay=true;
  await probe.click();
  await card.getByText('Ждём подтверждения…').waitFor();
  assert(await probe.isDisabled());
  assert(await stop.isEnabled());
  const old=commands.at(-1);
  assert.equal(old.type,'desktopProbe');
  assert.equal(old.session,'first');
  device.desktop={...device.desktop,session:'second',allowed:false};
  sync();
  await card.getByText('Проверка запрещена на компьютере.').waitFor();
  reply(old,{confirmed:true});
  delay=false;
  await shot('denied');
  const success=card.getByText('Компьютер подтвердил проверку файла.');
  assert.equal(await success.count(),0);
  assert(await probe.isDisabled());
  device.desktop.allowed=true;
  sync();
  confirmed=false;
  await probe.click();
  await card.getByText(/Нет подтверждения/).waitFor();
  await shot('unconfirmed');
  confirmed=true;
  await probe.click();
  await success.waitFor();
  assert.deepEqual(Object.keys(commands.at(-1)).sort(),['nodeId','requestId','session','type']);
  assert.equal(commands.at(-1).session,'second');
  await button('Журнал').click();
  await card.getByText('Проверка пройдена').waitFor();
  assert.equal(commands.at(-1).nodeId,device.id);
  assert(!('session' in commands.at(-1)));
  await card.scrollIntoViewIfNeeded();
  await shot('audit');
  await button('Скрыть журнал').click();
  await page.evaluate(()=>window.fastTimeout=true);
  delay=true;
  await probe.click();
  await card.getByText(/Нет подтверждения/).waitFor();
  reply(commands.at(-1),{confirmed:true});
  await page.evaluate(()=>window.fastTimeout=false);
  assert.equal(await success.count(),0);
  delay=true;
  await probe.click();
  await card.getByText('Ждём подтверждения…').waitFor();
  const interrupted=commands.at(-1);
  device.desktop={...device.desktop,session:'third',allowed:false};
  const previous=socket;
  await socket.close();
  await card.getByText('Проверка запрещена на компьютере.').waitFor();
  assert.notEqual(socket,previous);
  assert(await probe.isDisabled());
  assert.equal(commands.at(-1),interrupted);
  assert.equal(await success.count(),0);
  assert.equal(await card.getByText('Проверка пройдена').count(),0);
  delay=false;
  await shot('reconnected');
  page.once('dialog',d=>d.dismiss());
  await stop.click();
  assert(!commands.some(c=>c.type==='desktopStop'));
  page.once('dialog',d=>d.accept());
  await stop.click();
  await card.getByText(/Пауза подтверждена/).waitFor();
  assert.equal(commands.at(-1).type,'desktopStop');
  assert.equal(commands.at(-1).session,'third');
  assert(await stop.isDisabled());
  await shot('stop');
  device.online=false;
  sync();
  await card.getByText('Не в сети',{exact:true}).waitFor();
  assert.equal(await probe.count(),0);
  await shot('offline');
  assert.equal(await button('Обычная Node').getAttribute('aria-pressed'),'true');
  await button('Desktop').click();
  await page.getByLabel('Название машины').fill('Second');
  await button('Получить код Desktop').click();
  await code.waitFor();
  const before=commands.length;
  feature=0;
  await socket.close();
  await code.waitFor({state:'hidden'});
  await button('Desktop').waitFor({state:'hidden'});
  await page.getByText('Studio · В сети').waitFor();
  assert.equal(await card.count(),0);
  assert.equal(commands.length,before);
  await button('Подключить машину').click();
  await code.waitFor();
  assert.equal(commands.at(-1).type,'pairNode');
  feature=1;
  await socket.close();
  await card.waitFor();
  await code.waitFor({state:'hidden'});
  page.once('dialog',d=>d.accept());
  await button('Отозвать доступ').click();
  await card.getByText('Host подтвердил отзыв доступа.').waitFor();
  assert.equal(commands.at(-1).type,'revokeNode');
  assert.equal(commands.at(-1).nodeId,'desk');
  emit({type:'nodes',nodes:[mac],revoked:[{id:'desk',name:'Atlas'}]});
  await card.waitFor({state:'hidden'});
  await page.getByText('Отозванные подключения · 1').click();
  await page.getByText('Atlas · Доступ отозван').waitFor();
  await shot('revoked');
  assert.deepEqual(errors,[]);
  await page.close();
  console.log(width,'Desktop OK');
}
