import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({executablePath:'/usr/bin/chromium'});
try {
  for (const width of [320,390,1280]) await check(width);
} finally { await browser.close(); }

async function check(width) {
  const page = await browser.newPage({serviceWorkers:'block', offline:true, hasTouch:width<600,
    viewport:{width,height:width===320 ? 568 : width===390 ? 844 : 800}});
  page.setDefaultTimeout(6000);
  const host = 'test-host', deviceId = crypto.randomUUID(), id = crypto.randomUUID();
  const reminder = {id, text:'Купить продукты', rev:1, deviceId:null, placeId:'home', placeVersion:0,
    desired:'draft', observed:'pending', reason:null, lastAckAt:null};
  const reminders = [reminder];
  let notify;
  const phones = [{deviceId,name:'Pixel 9'}, {deviceId:crypto.randomUUID(),name:'Pixel 8'}];
  let devices = [];
  const writes = [];
  let revoked = false;
  await page.routeWebSocket('**/*', ws => {
    const send = msg => ws.send(JSON.stringify(msg));
    notify = message => send({type:'message',sessionId:1,message});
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
    return route.fulfill({json:{host,devices,reminders,acked:[]}});
  });
  const see = text => page.getByText(text,{exact:true}).waitFor();
  const click = name => page.getByRole('button',{name,exact:true}).click();
  const shot = async name => {
    assert(await page.locator('article').evaluateAll(cards => cards.every(card => card.scrollWidth <= card.clientWidth)),name);
    await page.screenshot({path:join(process.argv[3],name+'-'+width+'.png')});
  };
  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.goto('https://host.test/');
  await see('Когда приду домой, напомни купить продукты');
  await see('Купить продукты');
  await see('Открой Secretary на Android с сервисами Google Play.');
  await see('Где твой дом?');
  await shot('no-device');
  devices = phones;
  await refresh();
  await see('Выбери телефон');
  await shot('draft');
  await click('Pixel 9');
  await see('Жду подтверждения телефона');
  assert.deepEqual(writes,[{op:'assign',id,rev:1,deviceId}]);
  await see('Открой приложение на телефоне, чтобы подтвердить дом.');
  await shot('remote');
  console.log('OK draft, assign');
  await page.addInitScript(deviceId => {
    window.androidBridge = {};
    window.actions = [];
    window.Capacitor = {
      PluginHeaders:[{name:'GeoReminders',methods:['open','sync'].map(name => ({name,rtype:'promise'}))}],
      async nativePromise(plugin,method,args) {
        window.actions.push({plugin,method,args});
        if (window.failOpen && method === 'open') throw new Error('test-only');
        return {deviceId};
      }
    };
  }, deviceId);
  await page.reload();
  await see('Где твой дом?');
  await shot('home');
  await page.getByText('Подробнее').click();
  await see('Без связи телефон узнает об отмене или отзыве доступа только после синхронизации.');
  await page.getByText('Подробнее').click();
  await page.evaluate(()=>window.failOpen=true);
  await click('Я сейчас дома');
  await see('Телефон не открыл настройки.');
  await shot('error');
  await page.evaluate(()=>window.failOpen=false);
  await click('Обновить');
  await page.getByText(/Телефон не открыл настройки/).waitFor({state:'detached'});
  await click('Указать на карте');
  await page.waitForFunction(() => window.actions.some(a => a.args.action === 'map'));
  const actions = await page.evaluate(() => window.actions);
  assert.deepEqual(actions[0],{plugin:'GeoReminders',method:'sync',args:{host}});
  assert.deepEqual(actions.find(a => a.args.action === 'map'),{plugin:'GeoReminders',method:'open',args:{host,id,rev:2,action:'map'}});
  Object.assign(reminder,{placeVersion:1,observed:'unknown',lastAckAt:Date.now()});
  await refresh();
  await page.getByRole('button',{name:'Я уже вне дома'}).waitFor();
  await shot('unknown');
  await click('Я уже вне дома');
  for (const [observed, label] of [['registered','Телефон подтвердил настройку зоны'],
    ['missed','Телефон мог пропустить возвращение. Жду следующего выхода.']]) {
    reminder.observed = observed;
    await refresh();
    await see(label);
    await shot(observed);
  }
  Object.assign(reminder,{observed:'wait_exit'});
  await refresh();
  await see('Ты дома. Напомню, когда выйдешь и вернёшься.');
  await shot('wait-exit');
  await click('Отменить');
  await page.waitForFunction(()=>window.actions.some(a=>a.args.action==='cancel'));
  assert.deepEqual(await page.evaluate(()=>window.actions.filter(a=>a.args.action==='cancel')[0].args),{host,id,rev:2,action:'cancel'});
  assert.equal(writes.length,1);
  console.log('OK native setup, unknown, wait_exit');
  const office = {...reminder,id:crypto.randomUUID(),text:'Взять пропуск'};
  reminders.push(office);
  await refresh();
  const card = page.getByRole('article').filter({hasText:office.text});
  await card.getByText('Домой · Один раз').waitFor();
  Object.assign(office,{rev:office.rev+1,placeId:'office',placeVersion:0,observed:'paused',reason:'place'});
  notify({cursor:2,kind:'user',text:'Я имел в виду офис'});
  notify({cursor:3,kind:'agent',text:'Укажи офис на телефоне.'});
  await card.getByText('В офис · Приостановлено').waitFor();
  assert.doesNotMatch(await card.textContent(),/(?<!\p{L})дом/iu);
  await see('Где твой офис?');
  await see('Точка офиса пока не выбрана.');
  await card.scrollIntoViewIfNeeded();
  await shot('office');
  await click('Я сейчас в офисе');
  await click('Указать на карте');
  await page.waitForFunction(id => window.actions.filter(a => a.args.id === id).length === 2,office.id);
  const opened = await page.evaluate(() => window.actions.filter(a => a.method === 'open').slice(-2).map(a => a.args));
  assert.deepEqual(opened,['current','map'].map(action => ({host,id:office.id,rev:office.rev,action})));
  Object.assign(office,{placeVersion:1,observed:'unknown',reason:null});
  await refresh();
  await see('Я уже вне офиса');
  office.observed = 'wait_exit';
  await refresh();
  await see('Ты в офисе. Напомню, когда выйдешь и вернёшься.');
  office.observed = 'armed';
  await refresh();
  await see('Жду возвращения в офис');
  await card.getByText('Подробнее').click();
  assert.equal(await card.getByText('Забыть дом').count(),0);
  const home = page.getByRole('article').filter({hasText:reminder.text});
  await home.getByText('Подробнее').click();
  let confirmation;
  page.once('dialog',dialog => { confirmation = dialog.message(); return dialog.dismiss(); });
  await click('Забыть дом');
  assert.ok(confirmation.includes(reminder.text) && !confirmation.includes(office.text));
  await home.getByText('Подробнее').click();
  reminders.pop();
  await refresh();
  await card.waitFor({state:'detached'});
  console.log('OK office, current/map, wait_exit, armed, isolated home removal');
  const reasons = {
    home:'Точка дома пока не выбрана.',
    place:'Точка дома пока не выбрана.',
    limit:'На телефоне уже пять активных напоминаний.',
    registration:'Не удалось зарегистрировать геозону.',
    channel:'Канал уведомлений о напоминаниях отключён.',
    notifications:'Уведомления приложения отключены.',
    fine:'Нет доступа к точному местоположению.',
    background:'Нет доступа к местоположению в фоне.',
    location:'На телефоне отключена геолокация.',
    gms:'Сервисы Google Play недоступны.'
  };
  for (const [reason, explanation] of Object.entries(reasons)) {
    Object.assign(reminder,{observed:'paused',reason});
    await refresh();
    await see('Приостановлено');
    await see(explanation);
    await shot('paused-'+reason);
    if (reason === 'background') {
      await page.getByText('Подробнее').click();
      await see('Выбери «Местоположение» → «Разрешить в любом режиме».');
      await page.getByText('Подробнее').click();
      await click('Настройки телефона');
      await page.waitForFunction(()=>window.actions.some(a=>a.args.action==='settings'));
    }
  }
  Object.assign(reminder,{observed:'wait_exit',reason:null});
  await refresh();
  await see('Ты дома. Напомню, когда выйдешь и вернёшься.');
  await click('Изменить');
  await shot('edit');
  reminder.rev++;
  await page.getByLabel('Текст напоминания').fill('Купить молоко');
  await click('Сохранить');
  await see('Напоминание изменилось. Проверь актуальную версию.');
  await shot('conflict');
  assert.deepEqual(writes.at(-1),{op:'edit',id,rev:2,text:'Купить молоко'});
  await click('Изменить');
  await page.getByLabel('Текст напоминания').fill('Купить молоко');
  await click('Сохранить');
  await see('Купить молоко');
  await see('Телефон ещё может показать прежнее напоминание.');
  async function schedules() {
    await click('Список сессий');
    await page.getByTitle('Настройки',{exact:true}).click();
    await page.getByText('Расписания',{exact:true}).click();
    await see('Сохранённых расписаний пока нет.');
  }
  await schedules();
  await see('Купить молоко');
  await shot('schedules');
  await page.getByText('Подробнее').click();
  await shot('details');
  await page.getByText('Подробнее').click();
  reminders.push(office);
  office.desired = 'complete';
  for (const [observed,label] of Object.entries({fired:'Возвращение отмечено',posted:'Уведомление отправлено',
    uncertain:'Доставка не подтверждена',done:'Готово'})) {
    office.observed = observed;
    await refresh();
    await card.getByText(label,{exact:true}).waitFor();
    await shot(observed);
    assert.equal(await card.getByRole('button',{name:/Отменить|Изменить/}).count(),observed==='fired' ? 1 : 0);
  }
  reminders.pop();
  await refresh();
  await card.waitFor({state:'detached'});
  console.log('OK complete, fired, posted, uncertain, done');
  reminder.deviceId = devices[1].deviceId;
  reminder.observed = 'armed';
  await refresh();
  await see('Жду возвращения домой');
  await shot('armed');
  await click('Отменить');
  await see('Отменить напоминание?');
  await shot('cancel');
  await click('Оставить');
  assert.equal(writes.at(-1).op,'edit');
  await click('Отменить');
  await click('Да, отменить');
  await see('Жду подтверждения отмены');
  await shot('cancelling');
  reminder.observed='cancelled';
  await refresh();
  await see('Отменено');
  await shot('cancelled');
  assert.deepEqual(writes.at(-1),{op:'cancel',id,rev:4});
  await page.getByText('Подробнее').click();
  page.once('dialog',dialog => dialog.accept());
  await click('Забыть дом');
  await see('Телефон ещё не подтвердил удаление дома');
  assert.deepEqual(writes.at(-1),{op:'forget',id,rev:5,linked:[]});
  reminder.observed = 'posted';
  await refresh();
  await see('Уведомление отправлено');
  const warning = page.getByText('Телефон ещё не подтвердил удаление дома',{exact:true});
  await warning.waitFor();
  await page.reload();
  await see('Когда приду домой, напомни купить продукты');
  await see('Уведомление отправлено');
  await warning.waitFor();
  await shot('forget-posted');
  await schedules();
  reminder.observed = 'forgotten';
  await refresh();
  await see('Дом удалён');
  await shot('forgotten');
  assert.equal(await warning.count(),0);
  console.log('OK no device, ten paused reasons, forget after posted in schedules and chat, forgotten');
  revoked = true;
  await refresh();
  await page.getByText('Купить молоко').waitFor({state:'detached'});
  console.log('OK conflict, edit, schedules, cancel, forget, revoked');
  await page.close();
}
