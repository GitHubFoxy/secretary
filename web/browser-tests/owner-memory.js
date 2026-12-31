// node web/browser-tests/owner-memory.js <dist> [screenshots]
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {join} from 'node:path';
import {chromium} from 'playwright-core';

test('В память — только из основного чата и только с подтверждением', {timeout:25000}, async t => {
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
  const delayed = new Map();
  const decisions = () => sent.filter(c => c.type === 'memoryDecision').map(({requestId,...c}) => c);
  const plain = Promise.withResolvers();
  const source = 'Источник — выбранная реплика';
  const hint = 'Можно ответить „Да, сохрани в память“';
  const clarify = {type:'ownerMemory', clarify:true, message:'Какое правило сохранить?'};
  await page.routeWebSocket('**/ws', ws => {
    emit = data => ws.send(JSON.stringify(data));
    ws.onMessage(raw => {
      const command = JSON.parse(raw);
      sent.push(command);
      const {requestId,type,text} = command;
      const reply = data => emit({type:'reply',requestId,...data});
      if (type === 'read') return reply({messages,queue:[],hasMore:false});
      if (type === 'send' && text === 'да') plain.resolve();
      if (type === 'memoryDecision' && delayed.has(command.token))
        return delayed.get(command.token).resolve(() => reply({message:'Ответ получен'}));
      if (type === 'memoryDecision' && command.token === 'expired')
        return emit({type:'error',requestId,message:'Карточка устарела'});
      if (type === 'ownerMemoryPreview') {
        const answer = () => reply({card:{type:'ownerMemory',token:'test',key:'Расписание',value:text,source}});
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
  await page.getByText(source,{exact:true}).waitFor();
  await page.getByText(hint,{exact:true}).waitFor();
  await shot('4-preview');
  await page.setViewportSize({width:390,height:844});
  await shot('5-mobile');
  await page.setViewportSize({width:980,height:740});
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
  const input = page.locator('#message');
  const save = 'Да, сохрани в память', cancel = 'Отмени изменение памяти';
  const send = async value => {
    await input.fill(value);
    await button('Отправить').click();
  };
  const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const card = {type:'ownerMemory',token:'save',key:'Расписание',value:text};
  emit({...card,token:'expired'});
  await button('Запомнить').waitFor();
  await paint();
  await send(save);
  await page.getByText('Карточка устарела',{exact:true}).waitFor();
  assert.equal(await input.inputValue(),save);
  assert.deepEqual(decisions().at(-1),{type:'memoryDecision',token:'expired',confirm:true});

  emit({...card,old:'Старое значение '.repeat(100)});
  await button('Обновить').waitFor();
  await paint();
  await send(save);
  assert.equal(await input.inputValue(),save);
  emit(card);
  await button('Запомнить').waitFor();
  await paint();
  await page.evaluate(() => Object.defineProperty(document,'hasFocus',{configurable:true,value:() => false}));
  await send(save);
  await page.evaluate(() => { delete document.hasFocus; });
  assert.equal(decisions().length,3);
  await button('Прикрепить').click();
  await page.locator('input[type=file]:not([accept])').setInputFiles({
    name:'test.txt',mimeType:'text/plain',buffer:Buffer.from('test'),
  });
  await send(save);
  await page.getByText('Отправьте ответ отдельно, без вложений и прерывания.').waitFor();
  assert.equal(await input.inputValue(),save);
  await button('Удалить вложение test.txt').click();
  assert.equal(decisions().length,3);
  await send('да');
  await plain.promise;
  assert.equal(decisions().length,3);
  await input.fill(save);
  await input.press('Enter');
  await page.getByText('Запись сохранена').waitFor();
  assert.deepEqual(decisions().at(-1),{type:'memoryDecision',token:'save',confirm:true});
  assert.equal(await input.inputValue(),'');
  await send(save);
  assert.equal(decisions().length,4);

  const remove = {type:'ownerMemory',token:'delete',key:'Расписание',old:text};
  emit(remove);
  await button('Забыть').waitFor();
  await paint();
  assert.equal(await page.getByText(hint).count(),0);
  await send(save);
  assert.equal(decisions().length,4);
  await send(cancel);
  await page.getByText('Изменение отменено').waitFor();
  assert.deepEqual(decisions().at(-1),{type:'memoryDecision',token:'delete',confirm:false});
  assert.equal(decisions().length,5);
  assert.deepEqual(sent.filter(c => c.type === 'send').map(c => c.text),['да']);
  assert.equal(await input.inputValue(),'');
  emit({type:'ownerMemory',message:'Решение принято из чата'});
  await page.getByText('Решение принято из чата').waitFor();
  // A late decision must not erase a replacement draft, even with identical text.
  for (const token of ['replacement','edited']) {
    const pending = Promise.withResolvers();
    delayed.set(token,pending);
    emit({...card,token,key:token});
    await page.getByText(token,{exact:true}).waitFor();
    await paint();
    await send(save);
    const resolve = await pending.promise;
    if (token === 'replacement') {
      emit({...card,token:'next',key:'Другая запись'});
      await page.getByText('Другая запись').waitFor();
    }
    await input.fill('');
    await input.fill(save);
    resolve();
    if (token === 'edited') await page.getByText('Ответ получен').waitFor();
    else {
      emit({...card,token:'next',key:'Следующая карточка'});
      await page.getByText('Следующая карточка').waitFor();
    }
    assert.equal(await input.inputValue(),save);
  }
  assert.deepEqual(decisions().slice(5).map(c => c.token),['replacement','edited']);
  await button('Список сессий').click();
  await page.getByText('Тестовый специалист',{exact:true}).first().click();
  await page.getByText(messages[0].text,{exact:true}).waitFor();
  assert.equal(await menu.count(),0);
  emit({...remove,token:'specialist'});
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.getByText('Решение принято из чата').count(),0);
  assert.equal(await button('Забыть').count(),0);
  assert.equal(decisions().length,7);
  assert.deepEqual(errors,[]);
});
