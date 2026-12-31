// node web/browser-tests/owner-memory.js <dist> [screenshots]
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {join} from 'node:path';
import {chromium} from 'playwright-core';

test('В память — только из основного чата и только с подтверждением', async t => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM || '/usr/bin/chromium',
    args:['--disable-background-networking','--no-proxy-server']});
  t.after(() => browser.close());
  const page = await browser.newPage({serviceWorkers:'block', viewport:{width:390,height:844}});
  page.setDefaultTimeout(8000);
  const errors = [], sent = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const {pathname} = new URL(route.request().url());
    if (pathname === '/' || pathname.startsWith('/assets/') || pathname === '/build-version.json')
      return route.fulfill({path:join(process.argv[2], pathname === '/' ? 'index.html' : pathname)});
    return route.fulfill({json:{}});
  });
  const owner = (cursor,text) => ({kind:'user',cursor,text,images:[],clientMessageId:crypto.randomUUID()});
  const messages = [owner(1,'Встречи удобнее после обеда'),
    {kind:'agent',cursor:2,text:'Собираю расписание',progress:true},
    {kind:'agent',cursor:3,text:'Предложил **встречу** на [8 утра](https://example.invalid/hidden).'},
    owner(4,'Не делай так больше никогда, запомни')];
  let emit, late;
  const clarify = {type:'ownerMemory', clarify:true, message:'Какое правило сохранить?'};
  await page.routeWebSocket('**/ws', ws => {
    emit = data => ws.send(JSON.stringify(data));
    ws.onMessage(raw => {
      const command = JSON.parse(raw);
      sent.push(command);
      const {requestId,type,text} = command;
      const reply = data => emit({type:'reply',requestId,...data});
      if (type === 'read') return reply({messages,queue:[],hasMore:false});
      if (type === 'ownerMemoryPreview') {
        const answer = () => reply({card:{type:'ownerMemory',token:'test',key:'Расписание',value:text}});
        if (!late) { late = answer; return; }
        return answer();
      }
      reply({message:command.confirm ? 'Запись сохранена' : 'Изменение отменено',text:''});
    });
    emit({type:'hello', replyHost:'test', replyCursor:4});
    emit({type:'sessions',sessions:[{id:1,secretary:true,harness:'codex',status:'idle'},
      {id:2,name:'Тестовый специалист',harness:'codex',status:'idle'}]});
  });
  const button = name => page.getByRole('button',{name,exact:true});
  const menu = button('Меню сообщения');
  const field = page.getByLabel('Что запомнить?');
  const shot = name => process.argv[3] && page.screenshot({path:join(process.argv[3],name+'.png')});
  const actions = () => sent.filter(c => ['send','memoryDecision','ownerMemoryPreview'].includes(c.type))
    .map(({requestId,...c}) => c);
  await page.goto('http://127.0.0.1:39765/?secretary');
  await menu.first().waitFor();
  assert.equal(await menu.count(),3);
  await menu.first().click();
  await button('В память…').click();
  assert.equal(await field.inputValue(),messages[0].text);
  await field.fill('Сохранить отредактированный текст');
  emit({type:'ownerShortcut',label:'Открыть настройки',destination:'chat'});
  await page.getByText(/Пришла новая карточка/).waitFor();
  assert.equal(await field.inputValue(),'Сохранить отредактированный текст');
  await page.keyboard.press('Escape');
  await button('Открыть настройки').waitFor();
  await menu.first().click();
  await button('В память…').click();
  await field.fill('Другой черновик');
  emit(clarify);
  await page.getByText(/Пришла новая карточка/).waitFor();
  assert.equal(await field.inputValue(),'Другой черновик');
  await page.getByRole('dialog').getByRole('button',{name:'Закрыть'}).click();
  await button('Уточнить текст').waitFor();
  await field.waitFor({state:'hidden'});
  assert.deepEqual(actions(),[]);
  await shot('1-clarify');
  await button('Уточнить текст').click();
  assert.equal(await field.inputValue(),'');
  await field.fill('Устаревший ответ');
  await button('Предпросмотр').click();
  await button('Отмена').click();
  await menu.nth(1).click();
  await button('В память…').waitFor();
  await shot('2-menu');
  await button('В память…').click();
  assert.equal(await field.inputValue(),'Предложил встречу на 8 утра.');
  late();
  await page.setViewportSize({width:980,height:740});
  const text = 'Не назначать встречи раньше 10 утра';
  await field.fill('  '+text+'  ');
  await shot('3-edit');
  await button('Предпросмотр').click();
  await button('Запомнить').waitFor();
  await shot('4-preview');
  assert.deepEqual(actions(),[{type:'ownerMemoryPreview',text:'Устаревший ответ'},{type:'ownerMemoryPreview',text}]);
  await button('Отмена').click();
  await page.getByText('Изменение отменено').waitFor();
  assert.deepEqual(actions().at(-1),{type:'memoryDecision',token:'test',confirm:false});
  await page.getByRole('region',{name:'Личная память'}).getByText('Закрыть').click();
  emit(clarify);
  await button('Выбрать в чате').click();
  await menu.nth(1).click();
  await button('В память…').click();
  await field.fill(text);
  await button('Предпросмотр').click();
  await button('Запомнить').click();
  await page.getByText('Запись сохранена').waitFor();
  assert.deepEqual(actions().filter(c => c.confirm || c.type === 'send'),[{type:'memoryDecision',token:'test',confirm:true}]);
  await button('Список сессий').click();
  await page.getByText('Тестовый специалист',{exact:true}).first().click();
  await page.getByText(messages[0].text,{exact:true}).waitFor();
  assert.equal(await menu.count(),0);
  assert.equal(await page.getByText('Запись сохранена').count(),0);
  assert.deepEqual(errors,[]);
});
