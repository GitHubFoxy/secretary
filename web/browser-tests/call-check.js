// PLAYWRIGHT=/path/to/playwright-core/index.mjs node web/browser-tests/call-check.js /tmp/call-build
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { preview } from 'vite';
const server = await preview({build:{outDir:process.argv[2]},preview:{host:'127.0.0.1',port:5187,strictPort:true}});
const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright-core');
const browser = await chromium.launch({executablePath:'/usr/bin/chromium', args:['--autoplay-policy=no-user-gesture-required','--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']});

async function checkSignal(page) {
  const dot = page.locator('header .signal:visible');
  const frames = await dot.evaluate(el => {
    const [animation] = el.getAnimations();
    animation.pause();
    return [0, .25, .5, .75].map(progress => {
      animation.currentTime = animation.effect.getTiming().duration * progress;
      const style = getComputedStyle(el);
      return {box:el.getBoundingClientRect().toJSON(), scale:style.scale, transform:style.transform, filter:style.filter};
    });
  });
  assert(frames[0].box.width > 0);
  assert.notEqual(frames[0].filter, frames[2].filter);
  for (const frame of frames) {
    assert.deepEqual(frame.box, frames[0].box);
    assert.equal(frame.scale, 'none');
    assert.equal(frame.transform, 'none');
  }
  await page.emulateMedia({reducedMotion:'reduce'});
  assert.equal(await dot.evaluate(el => el.getAnimations().length), 0);
  await page.emulateMedia({reducedMotion:'no-preference'});
}

async function check(sheet, width, scenario) {
  const page = await browser.newPage({viewport:{width,height:width === 320 ? 568 : 800}, isMobile:width < 600, hasTouch:scenario === 'hangup' && width < 600, serviceWorkers:'block'});
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', e => { errors.push(e); console.error(e); });
  const session = {id:1, secretary:true, harness:'opencode', model:'alpha', status:'idle', reasoning:'low'};
  const decided = Promise.withResolvers();
  const messages = [], started = Promise.withResolvers();
  const writes = [], calls = [];
  const draftRequest = Promise.withResolvers();
  let socket, photo;
  const send = message => socket.send(JSON.stringify(message));
  const publish = () => send({type:'sessions', sessions:[session,{...session, id:2, secretary:false, name:'Studio', folder:'/studio', node_id:'remote', parent_id:1},
    {id:3, parent_id:2}, {id:4, parent_id:null, orphaned_worker:1}, {id:5, parent_id:null, name:'Local'}]});
  await page.routeWebSocket('**/*', ws => {
    socket = ws;
    ws.onMessage(data => {
      const cmd = JSON.parse(data);
      if (['callStart','callEnd'].includes(cmd.type)) calls.push(cmd);
      if (sheet && width === 1280 && cmd.type === 'draftSave') { if (cmd.text) draftRequest.resolve(cmd.requestId); else send({type:'reply',requestId:cmd.requestId}); return; }
      if (cmd.type === 'realtimeStart') started.resolve(cmd);
      if (cmd.type === 'realtimeDecision') { messages.push(cmd); decided.resolve(); }
      if (cmd.type === 'send' && cmd.images) photo = cmd;
      else if (['send','settings','callDelegate'].includes(cmd.type)) errors.push(cmd.type);
      if (cmd.type === 'cascadeCatalog') return send({type:'reply',requestId:cmd.requestId,
        asr:[{id:'speech'}],llm:[{id:'chat'}],tts:[{id:'voice',voices:['default']}]});
      send({type:'reply', requestId:cmd.requestId, text:'', draft:'', messages:[], queue:[], apps:[], notes:[],
        models:[{id:'openai/gpt-live-1', voices:['default']}]});
    });
    send({type:'hello'});
    publish();
  });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname !== '127.0.0.1') return route.abort();
    const path = url.pathname;
    if (path === '/' || path.startsWith('/assets/') || path === '/build-version.json')
      return route.continue();
    if (path.startsWith('/settings/agents/')) return route.fulfill({json:{text:'',system:''}});
    if (path === '/settings/specialist-model') return route.fulfill({body:'null'});
    if (path.startsWith('/voice') || route.request().method() === 'PUT') writes.push(path);
    return route.fulfill({json:{}});
  });
  await page.addInitScript(({width}) => {
    if (width !== 320) window.SecretaryOverlay = {close:() => window.overlayClosed = true};
    window.tracks = [];
    const media = navigator.mediaDevices;
    const get = media.getUserMedia.bind(media);
    media.getUserMedia = async options => {
      if (window.deny) throw new DOMException('private-script', 'NotAllowedError');
      let stream;
      if (options.audio) {
        const context = window.tone = new AudioContext();
        stream = context.createMediaStreamDestination().stream;
      } else stream = await get(options);
      window.tracks.push(...stream.getTracks());
      if (window.delayMedia) await new Promise(resolve => window.releaseMedia = resolve);
      return stream;
    };
  }, {width});
  const button = name => page.getByRole('button', {name, exact:true});
  const visible = text => page.getByText(text, {exact:true}).waitFor();
  const stopped = () => page.waitForFunction(() => tracks.length && tracks.every(t => t.readyState === 'ended'));
  await page.goto('http://127.0.0.1:5187/' + (sheet ? '?overlay' : ''));
  if (!sheet) {
    await button('Позвонить').waitFor();
    await checkSignal(page);
    await button('Позвонить').click();
  }
  const call = page.getByRole('region', {name:'Звонок', exact:true});
  const expand = button('Secretary · Раскрыть в приложении');
  const panel = button('Secretary · Вернуться к панели');
  const exit = button('Завершить звонок');
  const mic = button('Выключить микрофон');
  const unmute = button('Включить микрофон');
  page.once('dialog', async dialog => {
    assert.match(dialog.message(), /Использовать в звонке/);
    await dialog.accept();
  });
  await call.getByRole('button',{name:'Native',exact:true}).click();
  await mic.waitFor().catch(async error => { console.error(await call.innerText()); throw error; });
  assert.equal(await mic.getAttribute('aria-pressed'), 'true');
  const picker = call.getByRole('combobox', {name:'Модель Native',exact:true});
  const {callId,streamId} = await started.promise;
  const stream = {type:'realtime',callId,streamId};
  if (scenario === 'hangup') {
    await visible('Слушаю');
    await exit.waitFor();
    await exit.evaluate(el => Promise.all(el.getAnimations({subtree:true}).map(a => a.finished)));
    const rect = await exit.boundingBox();
    const microphone = await mic.boundingBox();
    assert(rect.height >= 48 && rect.width >= 200);
    assert(rect.x >= 12 && rect.x + rect.width <= width - 12);
    assert(rect.y >= microphone.y + microphone.height + 8);
    assert(page.viewportSize().height - rect.y - rect.height >= 12);
    assert.equal(await exit.locator('svg[aria-hidden=true]').count(), 1);
    assert(await page.evaluate(() => tracks.some(t => t.kind === 'audio' && t.readyState === 'live')));
    if (process.env.CALL_SHOTS) await page.screenshot({path:join(process.env.CALL_SHOTS, 'hangup-' + width + '.png')});
    if (width < 600) await exit.tap();
    else await exit.click();
    await call.waitFor({state:'hidden'});
    await stopped();
    assert.deepEqual(calls.map(c => c.type), ['callStart', 'callEnd']);
    assert.equal(calls[0].callId, calls[1].callId);
    assert.deepEqual(errors, []);
    console.log(width, 'hangup OK', rect);
    await page.close();
    return;
  }
  async function capture(label) {
    await call.evaluate(el=>Promise.allSettled(el.getAnimations({subtree:true}).filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished)));
    for (const control of [mic, sheet ? expand : exit]) {
      assert(await control.evaluate(el=>{
        const r=el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
      }));
    }
    if (process.env.CALL_SHOTS) await page.screenshot({path:join(process.env.CALL_SHOTS,label+'-'+(sheet?'panel':'full')+'-'+width+'.png')});
  }
  if (scenario) {
    const card = page.getByRole('region', {name:'Запрос согласия'});
    if (scenario === 'review') {
      const request = {...stream,kind:'proposal',action:'report',task:0,tasks:[]};
      send({...request,token:'look',text:'Обсудим отчёт'});
      await card.waitFor();
      await capture('review');
      assert.equal(messages.length,0);
      await card.getByRole('button',{name:'Посмотреть'}).click();
      await Promise.race([decided.promise,page.waitForTimeout(3000)]);
      assert.deepEqual(messages.map(m=>[m.token,m.action,m.text]),[['look','report','Обсудим отчёт']]);
      send({...request,token:'share',text:'',preview:'В отчёте три пункта.'});
      await card.getByText('В отчёте три пункта.',{exact:true}).waitFor();
      send({...stream,kind:'dismiss',token:'look'});
      await capture('share');
      assert.equal(messages.length,1);
      await card.getByRole('button',{name:'Отклонить'}).click();
      await card.waitFor({state:'hidden'});
      await mic.click();
      await unmute.waitFor();
      assert.deepEqual(messages.map(m=>[m.token,m.action]),[['look','report'],['share','reject']]);
      assert.deepEqual(errors,[]);
      await page.close();
      return;
    }
    if (['delivery','direct','schedule','android'].includes(scenario)) {
      const tool = scenario === 'android' ? {name:'android_action',args:{action:'scroll_down',target:'youtube'}}
        : scenario === 'schedule' ? {name:'schedule_add',args:{message:'Secretary',cron:'0 9 * * *'}}
        : scenario === 'delivery' ? {name:'delivery',args:{}} : {name:'send',args:{id:2,message:'Проверь итоговую сумму в отчёте.'}};
      const inputSchema = scenario === 'android'
        ? {properties:{action:{type:'string',enum:['scroll_down']},target:{type:'string',enum:['youtube']}},required:['action','target']}
        : tool.name === 'schedule_add'
        ? {properties:{session_id:{type:'number'},message:{type:'string'},cron:{type:'string'}},required:['message']}
        : tool.name === 'send'
        ? {properties:{id:{type:'number'},message:{type:'string'}},required:['id','message']}
        : {properties:{id:{type:'integer'}},required:[]};
      send({...stream,kind:'proposal',token:'exact',action:'tool',tasks:[],tool,tools:[{name:tool.name,inputSchema}],
        threads:[{id:1},{id:2,name:'Тестовый специалист'},{id:3,live:true}]});
      await card.waitFor();
      assert.equal(await card.locator('input,textarea,select').count(),0);
      assert.equal(await page.locator('dialog[open]').count(),0);
      if (scenario === 'direct') assert.match(await card.innerText(),/#2 · Тестовый специалист/);
      if (scenario === 'schedule') assert.match(await card.innerText(),/#1 · Secretary/);
      for (const value of Object.values(tool.args)) assert((await card.innerText()).includes(String(value)));
      assert.equal(messages.length,0);
      await capture(scenario);
      await card.getByRole('button',{name:'Разрешить'}).click();
      await card.waitFor({state:'hidden'});
      await Promise.race([decided.promise,page.waitForTimeout(3000)]);
      assert.equal(messages.length,1);
      const {requestId,...decision} = messages[0];
      assert.deepEqual(decision,{type:'realtimeDecision',id:1,callId,streamId,token:'exact',action:'tool',...tool});
      if (scenario === 'android') {
        const message = 'Результат действия на Android неизвестен. Повторять не буду.';
        const value = JSON.stringify({...tool.args,result:{status:'timeout',elapsedMs:5000}}, null, 2);
        send({...stream,kind:'toolResult',value,notice:message});
        send({...stream,kind:'task',message:'Другая задача'});
        send({...stream,kind:'task',message});
        const receipt = page.getByRole('region',{name:'Ответ инструмента'});
        await receipt.waitFor();
        await capture('result');
        assert.equal(await page.locator('dialog[open],[aria-modal=true]:visible').count(),0);
        assert.equal(await receipt.locator('pre').textContent(), value);
        const warning = receipt.getByText(message,{exact:true});
        await warning.waitFor({timeout:3000});
        assert.equal(await call.getByText(message,{exact:true}).count(),1);
        assert(await warning.evaluate(el => {
          const box = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(box.x + box.width/2, box.y + box.height/2));
        }));
        await receipt.getByRole('button',{name:'Закрыть'}).click();
        await call.getByText(message,{exact:true}).waitFor();
      }
      assert.deepEqual(errors,[]);
      await page.close();
      return;
    }
    const action = scenario === 'send' ? 'secretary' : scenario === 'preview' ? 'context' : scenario === 'unclear' ? 'cancel' : 'start';
    const text = action === 'context' ? '' : 'Проверь отчёт за сегодня';
    const preview = 'Встреча в пятницу в 15:00.\n' + 'Текст для проверки. '.repeat(30);
    send({...stream,kind:'proposal',token:'abc',action,tasks:[],text,
      ...(action === 'context' ? {preview} : {}),threads:[{id:1},{id:2,name:'Studio',folder:'/studio',node:'remote'}]});
    const reject = scenario === 'cancel' || scenario === 'unclear';
    if (scenario === 'unclear') {
      await call.getByText(/Уточните действие/).waitFor();
      assert.equal(await card.count(),0);
    } else {
      await card.waitFor();
      assert.equal(messages.length,0);
      assert((await card.textContent()).includes(action === 'context' ? preview : text));
      if (action === 'secretary') assert.match(await card.innerText(),/#1 · Secretary/);
    }
    await capture(scenario);
    if (scenario === 'send') {
      await card.getByRole('button',{name:'Чат и текст'}).click();
      const draft = call.getByRole('region',{name:'Передать в чат'});
      assert.equal(await draft.getByLabel('Сообщение').inputValue(),text);
      await draft.getByLabel('Чат',{exact:true}).selectOption({index:1});
      assert.match(await draft.innerText(),/\/studio · remote/);
      await draft.getByLabel('Сообщение').fill('Изменено');
      await capture('dictation');
      assert.equal(messages.length,0);
      await draft.getByRole('button',{name:'Отправить'}).click();
      await draft.waitFor({state:'hidden'});
    } else if (scenario === 'disconnect') await socket.close();
    else if (scenario !== 'unclear') await card.getByText(reject ? 'Отклонить' : action === 'context' ? 'Передать' : 'Разрешить',{exact:true}).click();
    await card.waitFor({state:'hidden'});
    if (scenario === 'disconnect') assert.equal(messages.length,0);
    else {
      await Promise.race([decided.promise,page.waitForTimeout(3000)]);
      assert.equal(messages.length,1);
      const {requestId,...decision} = messages[0];
      assert.deepEqual(decision,{type:'realtimeDecision',id:1,callId,streamId,token:'abc',action:scenario==='unclear'?'clarify':reject?'reject':action,task:0,
        text:reject?'':scenario === 'send'?'Изменено':text,...(action === 'secretary' ? {thread:2} : {})});
    }
    assert.deepEqual(errors, []);
    await page.close();
    return;
  }
  if (sheet) {
    await expand.waitFor();
    send({...stream,kind:'task',message:'Поручение принято'});
    await visible('Поручение принято');
    await expand.click();
    await button('Открыть профиль').click();
    await page.getByText('Secretary Agent', {exact:true}).first().click();
    const draft = page.getByRole('textbox',{name:/Инструкции/});
    await draft.fill('Черновик без сохранения');
    await button('Открыть панель Secretary').click();
    await button('Свернуть в шар').click();
    assert.equal(await draft.inputValue(), 'Черновик без сохранения');
    if (width !== 390) await draft.fill('');
    if (width === 1280) {
      await button('Назад').click();
      await button('Назад').click();
      await button('Свернуть в шар').click();
      await page.locator('#message').fill('Без подтверждения');
    }
    await button('Открыть панель Secretary').click();
    await expand.click();
    const lastCallId = calls.at(-1).callId;
    const back = () => page.evaluate(() => window.dispatchEvent(new Event('secretary-overlay-back', {cancelable:true})));
    if (width === 1280) assert.equal(await back(), false);
    else await exit.click();
    if (width === 390) {
      await stopped();
      assert.equal(await draft.inputValue(), 'Черновик без сохранения');
      await draft.fill('');
      await button('Назад').click();
      await button('Назад').click();
    }
    if (width === 1280) {
      await stopped();
      await button('Закрыть окно').click();
      assert.equal(await page.locator('#message').inputValue(), 'Без подтверждения');
      assert(!await page.evaluate(() => window.overlayClosed));
      assert.equal(await back(), false);
      const requestId = await Promise.race([draftRequest.promise, new Promise((_, reject) => setTimeout(() => reject(Error("draftSave")), 5000).unref())]);
      const warning = page.getByText('Звонок завершён. Сохраните изменения перед закрытием.');
      await warning.waitFor();
      send({type:'reply', requestId});
      await warning.waitFor({state:'hidden'});
      await page.waitForFunction(() => window.dispatchEvent(new Event('secretary-overlay-back', {cancelable:true})));
      await page.locator('#message').fill('');
      await warning.waitFor();
      await warning.waitFor({state:'hidden'});
      await button('Голосовое сообщение').press('Enter');
      const recording = page.getByText('Завершите запись сообщения перед закрытием.');
      await recording.waitFor();
      assert.equal(await back(), false);
      await button('Удалить запись').click();
      await recording.waitFor({state:'hidden'});
      assert.equal(await back(), true);
      assert.equal(calls.filter(c => c.type === 'callEnd' && c.callId === lastCallId).length, 1);
    } else if (width === 320) await page.waitForURL('http://127.0.0.1:5187/');
    else await page.waitForFunction(() => window.overlayClosed);
  } else {
    await visible('Слушаю');
    const face = call.locator('svg.listening');
    await face.waitFor();
    assert(await face.evaluate(el => el.getAnimations({subtree:true}).length > 0));
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.equal(await face.evaluate(el => el.getAnimations({subtree:true}).length), 0);
    await page.emulateMedia({reducedMotion:'no-preference'});
    await button('Свернуть в шар').click();
    await button('Список сессий').click();
    await page.getByText('Studio',{exact:true}).click();
    await button('Открыть панель Secretary').click();
    assert.deepEqual(calls.map(c=>c.type), ['callStart']);
    await expand.click();
    await panel.click();
    await expand.click();
    await exit.waitFor();
    assert.deepEqual(await page.evaluate(() => tracks.map(t => t.readyState)), ['live']);
    send({...stream,kind:'liveAudio',audio:Buffer.alloc(48000,32).toString('base64')});
    await visible('Озвучиваю');
    assert(await picker.isDisabled());
    await mic.click();
    assert.equal(await unmute.getAttribute('aria-pressed'), 'false');
    await visible('Микрофон выключен');

    await button('Камера').click();
    await page.waitForFunction(() => document.querySelector('video')?.videoWidth);
    await button('Снимок').click();
    await visible('Снимок отправлен');
    assert.equal(photo.images[0].type, 'image/jpeg');
    assert.equal(photo.id, 1);
    assert(photo.images[0].data.length > 0);
    assert(await button('Диагностика звонка').isEnabled());
    assert(!/демо|смахните вверх|тап по фону/i.test(await call.innerText()));
    await button('Выключить камеру').click();

    await button('Открыть профиль').click();
    const profile = page.getByTitle('Настройки', {exact:true});
    await profile.click();
    await page.getByRole('button',{name:/^Звонки/}).click();
    await page.getByText(/Идёт звонок/).waitFor();
    const model = button('Модель Native');
    assert(await model.isDisabled());
    assert.deepEqual(writes, []);
    await button('Открыть панель Secretary').click();
    await expand.click();
    session.status = 'running';
    publish();
    await picker.waitFor();
    assert.equal(await picker.locator('option').count(),1);
    assert.equal(await picker.inputValue(),'openai/gpt-live-1');
    await exit.click();
    await stopped();
    assert(await model.isEnabled());
    await button('Назад').click();
    await button('Назад').click();
    await page.evaluate(() => window.deny = true);
    await button('Позвонить').click();
    await page.getByText(/Разрешите доступ к микрофону в настройках/).waitFor();
    await page.evaluate(() => window.deny = false);
    await button('Включить микрофон').click();
    await button('Выключить микрофон').waitFor();
    await exit.click();
    await stopped();
    await page.evaluate(() => window.delayMedia = true);
    await button('Позвонить').click();
    await page.waitForFunction(() => !!window.releaseMedia);
    await exit.click();
    await page.evaluate(() => { window.delayMedia = false; window.releaseMedia(); });
    await stopped();
    await button('Позвонить').click();
    await button('Выключить микрофон').waitFor();
    await page.waitForFunction(() => document.querySelector('time')?.textContent >= '00:02');
    const before = calls.at(-1).callId;
    await socket.close();
    await stopped();
    await page.getByRole('button',{name:'Включить микрофон',exact:true,disabled:false}).waitFor();
    assert.notEqual(calls.at(-1).callId, before);
    assert.equal(await call.locator('time').textContent(), '00:00');
  }
  if (!sheet || width !== 320) await stopped();
  assert(!(await page.locator('body').innerText()).includes('private-script'));
  assert.deepEqual(errors, []);
  await page.close();
  console.log(width, sheet ? 'overlay OK' : 'full OK');
}
try {
  for (const width of [320,390,1280]) {
    await check(false,width,'send');
    await check(false,width,'review');
    await check(false,width,'direct');
    await check(false,width,'preview');
    await check(true,width,'direct');
    await check(true,width,'unclear');
  }
  await check(false, 1280, 'android');
  for (const scenario of ['android','delivery','schedule','delegate','send','cancel','disconnect']) await check(true, 320, scenario);
  for (const width of [320, 390, 1280]) await check(false, width, 'hangup');
  for (const width of [320, 390, 1280]) {
    await check(false, width);
    await check(true, width);
  }
} finally { await browser.close(); await server.close(); }
