import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({executablePath:'/usr/bin/chromium'});
try {
  const page = await browser.newPage({serviceWorkers:'block', viewport:{width:390,height:844}});
  page.setDefaultTimeout(12000);
  const host = 'test-host', deviceId = crypto.randomUUID(), id = crypto.randomUUID();
  const reminder = {id, text:'Купить продукты', rev:1, deviceId:null, placeId:'home', placeVersion:0,
    desired:'draft', observed:'pending', reason:null, lastAckAt:null};
  const devices = [{deviceId,name:'Pixel 9'}, {deviceId:crypto.randomUUID(),name:'Pixel 8'}];
  const writes = [];
  let revoked = false;
  await page.routeWebSocket('**/*', ws => {
    const send = msg => ws.send(JSON.stringify(msg));
    ws.onMessage(raw => send({type:'reply',requestId:JSON.parse(raw).requestId,
      messages:[{cursor:1,kind:'user',text:'Когда приду домой, напомни купить продукты'}],
      schedules:[],queue:[],apps:[],notes:[],text:''}));
    send({type:'hello',replyHost:host});
    send({type:'sessions',sessions:[{id:1,secretary:true,status:'idle',harness:'codex'}]});
  });
  await page.route('**/*', route => {
    const req = route.request(), {pathname} = new URL(req.url());
    if (pathname === '/' || pathname.startsWith('/assets/'))
      return route.fulfill({path:join(process.argv[2],pathname === '/' ? 'index.html' : pathname)});
    if (pathname !== '/api/geo') return route.fulfill({json:{}});
    assert.equal(req.headers()['x-secretary-host'],host);
    if (revoked) return route.fulfill({status:401});
    if (req.method() === 'POST') {
      const body = req.postDataJSON();
      writes.push(body);
      if (body.rev !== reminder.rev) return route.fulfill({status:409});
      reminder.rev++;
      reminder.observed = 'pending';
      if (body.op === 'assign') Object.assign(reminder,{deviceId:body.deviceId,desired:'active'});
      if (body.op === 'edit') reminder.text = body.text;
      if (['cancel','forget'].includes(body.op)) reminder.desired = body.op;
    }
    return route.fulfill({json:{host,devices,reminders:[reminder],acked:[]}});
  });
  const see = text => page.getByText(text,{exact:true}).waitFor();
  const click = name => page.getByRole('button',{name,exact:true}).click();
  const shot = name => page.screenshot({path:join(process.argv[3],name+'.png')});
  await page.goto('https://host.test/');
  await see('Когда приду домой, напомни купить продукты');
  await see('Купить продукты');
  await shot('draft');
  await click('Pixel 9');
  await see('Жду подтверждения телефона');
  assert.deepEqual(writes,[{op:'assign',id,rev:1,deviceId}]);
  await see('Открой приложение на телефоне, чтобы подтвердить дом.');
  console.log('OK draft, assign');
  await page.addInitScript(deviceId => {
    window.androidBridge = {};
    window.actions = [];
    window.Capacitor = {
      PluginHeaders:[{name:'GeoReminders',methods:['open','sync'].map(name => ({name,rtype:'promise'}))}],
      async nativePromise(plugin,method,args) {
        window.actions.push({plugin,method,args});
        return {deviceId};
      }
    };
  }, deviceId);
  await page.reload();
  await see('Где твой дом?');
  await shot('home');
  await click('Указать на карте');
  await page.waitForFunction(() => window.actions.some(a => a.method === 'open'));
  const actions = await page.evaluate(() => window.actions);
  assert.deepEqual(actions[0],{plugin:'GeoReminders',method:'sync',args:{host}});
  assert.deepEqual(actions.find(a => a.method === 'open'),{plugin:'GeoReminders',method:'open',args:{host,id,rev:2,action:'map'}});
  Object.assign(reminder,{placeVersion:1,observed:'unknown',lastAckAt:Date.now()});
  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await refresh();
  await click('Я уже вне дома');
  Object.assign(reminder,{observed:'wait_exit'});
  await refresh();
  await see('Сейчас ты дома. Напомню после выхода, когда вернёшься.');
  await shot('wait-exit');
  console.log('OK native setup, unknown, wait_exit');
  await click('Изменить');
  reminder.rev++;
  await page.getByLabel('Текст напоминания').fill('Купить молоко');
  await click('Сохранить');
  await see('Напоминание изменилось. Проверь актуальную версию.');
  assert.deepEqual(writes.at(-1),{op:'edit',id,rev:2,text:'Купить молоко'});
  await click('Изменить');
  await page.getByLabel('Текст напоминания').fill('Купить молоко');
  await click('Сохранить');
  await see('Купить молоко');
  await see('Телефон ещё может показать прежнее напоминание.');
  await click('Список сессий');
  await page.getByTitle('Настройки',{exact:true}).click();
  await page.getByText('Расписания',{exact:true}).click();
  await see('Сохранённых расписаний пока нет.');
  await see('Купить молоко');
  await shot('schedules');
  reminder.deviceId = devices[1].deviceId;
  reminder.observed = 'armed';
  await refresh();
  await see('Жду возвращения домой');
  await click('Отменить');
  await see('Жду подтверждения отмены');
  assert.deepEqual(writes.at(-1),{op:'cancel',id,rev:4});
  await page.getByText('Подробнее').click();
  page.once('dialog',dialog => dialog.accept());
  await click('Забыть дом');
  await see('Телефон ещё не подтвердил удаление дома');
  assert.deepEqual(writes.at(-1),{op:'forget',id,rev:5});
  revoked = true;
  await refresh();
  await page.getByText('Купить молоко').waitFor({state:'detached'});
  console.log('OK conflict, edit, schedules, cancel, forget, revoked');
} finally { await browser.close(); }
