// PLAYWRIGHT=/path/to/playwright-core/index.mjs node web/browser-tests/call-check.js /tmp/call-build
import assert from 'node:assert/strict';
import { join } from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright-core');
const browser = await chromium.launch({executablePath:'/usr/bin/chromium', args:['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']});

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

async function check(sheet, width, scenario, transcript) {
  const page = await browser.newPage({viewport:{width,height:width === 320 ? 568 : 800}, isMobile:width < 600, hasTouch:scenario === 'hangup' && width < 600, serviceWorkers:'block'});
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => { errors.push(e); console.error(e); });
  const session = {id:1, secretary:true, harness:'opencode', model:'alpha', status:'idle', reasoning:'low'};
  const android = scenario === 'android';
  const messages = [], submitted = Promise.withResolvers();
  const writes = [], calls = [];
  const draftRequest = Promise.withResolvers();
  let requests = 0, socket, settings, photo, engine = 'piper';
  const send = message => socket.send(JSON.stringify(message));
  const publish = () => send({type:'sessions', sessions:[session,{...session, id:2, secretary:false, name:'Studio', folder:'/studio', node_id:'remote', parent_id:1},
    {id:3, parent_id:2}, {id:4, parent_id:null, orphaned_worker:1}, {id:5, parent_id:null, name:'Local'}]});
  await page.routeWebSocket('**/*', ws => {
    socket = ws;
    ws.onMessage(data => {
      const cmd = JSON.parse(data);
      if (cmd.type === 'androidRun') {
        submitted.resolve(cmd);
        return send({type:'reply', requestId:cmd.requestId, status:'timeout'});
      }
      if (['callStart','callEnd'].includes(cmd.type)) calls.push(cmd);
      if (sheet && width === 1280 && cmd.type === 'draftSave') { if (cmd.text) draftRequest.resolve(cmd.requestId); else send({type:'reply',requestId:cmd.requestId}); return; }
      if (cmd.type === 'send' || cmd.type === 'callDelegate') { messages.push(cmd); submitted.resolve(cmd); }
      if (cmd.type === 'send' && cmd.images) photo = cmd;
      if (cmd.type === 'settings') { settings = cmd; return; }
      send({type:'reply', requestId:cmd.requestId, text:'', draft:'', messages:[], queue:[], apps:[], notes:[]});
    });
    send({type:'hello'});
    publish();
  });
  const recognition = Promise.withResolvers();
  const catalog = Promise.withResolvers();
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname !== '127.0.0.1') return route.abort();
    const path = url.pathname;
    if (path === '/' || path.startsWith('/assets/') || path === '/build-version.json')
      return route.fulfill({path:join(process.argv[2], path === '/' ? 'index.html' : path)});
    if (path.startsWith('/settings/agents/')) return route.fulfill({json:{text:'',system:''}});
    if (path === '/settings/specialist-model') return route.fulfill({body:'null'});
    if (path === '/voice/options') return route.fulfill({json:{
      asr:{selected:'gigaam', options:[{id:'gigaam', label:'GigaAM', available:true}, {id:'whisper', label:'Whisper', available:true}]},
      tts:{selected:engine, options:[{id:'piper', label:'Piper', available:true}, {id:'other', label:'Другой', available:true}, {id:'missing', label:'Нет голоса', available:false}]},
    }});
    if (['/settings/voice', '/settings/tts'].includes(path)) {
      const request = route.request();
      if (request.postData() === 'other') engine = 'other';
      writes.push([request.method(), path, request.postData()]);
      return route.fulfill({status:request.postData() === 'piper' ? (width === 320 ? 200 : 400) : 204});
    }
    if (path === '/voice' && scenario) {
      if (!Array.isArray(transcript)) return route.fulfill({json:{text:transcript}});
      const text = transcript.shift();
      if (text === 'Передай в чат.') await recognition.promise;
      else recognition.resolve();
      return route.fulfill({json:{text}});
    }
    if (path === '/voice') { await recognition.promise; return route.fulfill({status:500, body:'private-script'}); }
    if (path === '/model-details') {
      requests++;
      await catalog.promise;
      return route.fulfill({json:sheet ? [{id:'alpha'}] : [{id:'alpha'}, {id:'beta'}]});
    }
    return route.fulfill({json:{}});
  });
  await page.addInitScript(({sheet, width, split, android}) => {
    if (android) window.Capacitor = {
      PluginHeaders:[{name:'AndroidActions', methods:['enable','disable','addListener','removeListener'].map(name => ({name, rtype:'promise'}))}],
      nativeCallback:() => 'listener', nativePromise:async (_,method,args) => ({token:args?.token, installed:['youtube']}),
    };
    if (width !== 320) window.SecretaryOverlay = {close:() => window.overlayClosed = true};
    window.tracks = [];
    const media = navigator.mediaDevices;
    const get = media.getUserMedia.bind(media);
    media.getUserMedia = async options => {
      if (window.deny) throw new DOMException('private-script', 'NotAllowedError');
      let stream;
      if ((sheet || android) && (!window.tone || (split && tracks.length === 1))) {
        const context = window.tone = new AudioContext();
        const output = context.createMediaStreamDestination();
        const tone = context.createOscillator();
        tone.frequency.value = 180;
        tone.connect(output);
        tone.start(context.currentTime + 0.2);
        tone.stop(context.currentTime + 0.9);
        stream = output.stream;
      } else stream = await get(options);
      window.tracks.push(...stream.getTracks());
      if (window.delayMedia) await new Promise(resolve => window.releaseMedia = resolve);
      return stream;
    };
  }, {sheet, width, android, split:Array.isArray(transcript)});
  const button = name => page.getByRole('button', {name, exact:true});
  const visible = text => page.getByText(text, {exact:true}).waitFor();
  const stopped = () => page.waitForFunction(() => tracks.length && tracks.every(t => t.readyState === 'ended'));
  await page.goto('http://127.0.0.1:5187/' + (sheet ? '?overlay' : ''));
  if (!sheet) {
    await button('Позвонить').waitFor();
    if (android) {
      await page.locator('#message').fill('/android on');
      await page.locator('#message').evaluate(el => el.form.requestSubmit());
      await page.getByText(/Действия включены/).waitFor();
    }
    await checkSignal(page);
    await button('Позвонить').click();
  }
  const call = page.getByRole('region', {name:'Звонок', exact:true});
  const expand = button('Secretary · Раскрыть в приложении');
  const panel = button('Secretary · Вернуться к панели');
  const exit = button('Завершить звонок');
  const mic = button('Выключить микрофон');
  const unmute = button('Включить микрофон');
  await mic.waitFor();
  assert.equal(await mic.getAttribute('aria-pressed'), 'true');
  assert.equal(await call.getByRole('combobox').count(), 0);
  assert.equal(requests, 0);
  if (android) {
    const warning = call.getByRole('status').filter({hasText:/Результат неизвестен, не повторяйте.*youtube/});
    await warning.waitFor();
    await panel.click();
    await expand.waitFor();
    await warning.waitFor();
    assert.equal((await submitted.promise).args.action, 'scroll_down');
    assert.deepEqual(messages, []);
    assert.deepEqual(errors, []);
    await page.close();
    console.log('Android radio OK');
    return;
  }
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
  if (scenario) {
    const dialog = page.getByRole('dialog', {name:'Передать в чат'});
    if (scenario === 'speech') {
      const cmd = await Promise.race([submitted.promise, dialog.waitFor()]);
      assert.equal(cmd.voice, true);
      assert.equal(cmd.callId, calls[0].callId);
      assert.equal(cmd.id, 1);
    } else {
      await dialog.waitFor();
      assert.equal(messages.length, 0);
      assert.equal(await dialog.locator('option').count(), 3);
      assert.match(await dialog.locator('option').nth(1).textContent(), /Studio.*\/studio.*remote/);
      assert.equal(await dialog.locator('textarea').inputValue(), 'Привет!');
      if (scenario === 'delegate') {
        await dialog.getByRole('checkbox').check();
        assert.equal(await dialog.locator('select').isDisabled(), true);
        await dialog.getByText('Поручить',{exact:true}).click();
        await dialog.waitFor({state:'hidden'});
        assert.equal(messages.length,1);
        const {key,requestId,...cmd}=messages[0];
        assert.match(key,/^[0-9a-f-]{36}$/);
        assert.deepEqual(cmd,{type:'callDelegate',id:1,callId:calls[0].callId,text:'Привет!'});
        assert.deepEqual(errors, []);
        await page.close();
        return;
      }
      if (scenario !== 'send') {
        if (scenario === 'disconnect') await socket.close();
        else await dialog.getByText('Отмена').click();
        await dialog.waitFor({state:'hidden'});
        await expand.click();
        await exit.click();
        await stopped();
        assert.equal(messages.length, 0);
        assert.deepEqual(errors, []);
        await page.close();
        return;
      }
      await dialog.locator('select').selectOption({index:1});
      await dialog.locator('textarea').fill('Изменено');
      await dialog.getByText('Отправить').click();
      await dialog.waitFor({state:'hidden'});
      assert.equal(messages.length, 1);
      const {requestId, clientMessageId, ...command} = messages[0];
      assert.match(clientMessageId, /^[0-9a-f-]{36}$/);
      assert.deepEqual(command, {type:'send', id:2, text:'Изменено', immediate:false});
    }
    assert.deepEqual(errors, []);
    await page.close();
    return;
  }
  if (sheet) {
    await expand.waitFor();
    await visible('Распознаю речь');
    recognition.resolve();
    await visible('Не удалось распознать речь. Повторите или напишите в чат.');
    await page.reload();
    await mic.waitFor();
    send({type:'speech_error', message:'private-script'});
    await visible('Озвучка недоступна. Ответ можно прочитать в чате.');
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
    send({type:'speech_start'});
    send({type:'speech_audio', rate:16000, data:Buffer.alloc(160000).toString('base64')});
    await visible('Озвучиваю');
    await mic.click();
    await stopped();
    assert.equal(await unmute.getAttribute('aria-pressed'), 'false');
    await visible('Озвучиваю');
    send({type:'speech_cancel'});
    await visible('Микрофон выключен');

    await button('Камера').click();
    await page.waitForFunction(() => document.querySelector('video')?.videoWidth);
    await button('Снимок').click();
    await visible('Снимок отправлен');
    assert.equal(photo.images[0].type, 'image/jpeg');
    assert.equal(photo.id, 1);
    assert(photo.images[0].data.length > 0);
    assert(await button('Видео недоступно').isDisabled());
    assert(!/демо|смахните вверх|тап по фону/i.test(await call.innerText()));
    await button('Выключить камеру').click();
    await stopped();

    await button('Открыть профиль').click();
    const profile = page.getByTitle('Настройки', {exact:true});
    await profile.click();
    await page.getByText(/Идёт звонок/).waitFor();
    await button('Каскад Alpha').click();
    await visible('Загружаю модели…');
    catalog.resolve();
    const field = name => page.getByRole('combobox', {name, exact:true});
    const asr = field('Распознавание'), tts = field('Озвучка'), model = field('Модель');
    for (const select of [asr, tts, model]) assert(await select.isDisabled());
    assert(await button('Прямой голос').isDisabled());
    assert(await tts.locator('option[value=missing]').isDisabled());
    assert.deepEqual(writes, []);
    assert.equal(settings, undefined);
    await button('Открыть панель Secretary').click();
    await expand.click();
    session.status = 'running';
    publish();
    await visible('Готовлю ответ');
    await exit.click();
    await visible('Сменить модель можно после ответа');
    assert(await model.isDisabled());
    session.status = 'idle';
    publish();
    await asr.selectOption('whisper');
    await tts.selectOption('other');
    assert.equal(await asr.inputValue(), 'whisper');
    await tts.selectOption('piper');
    await page.getByText(/Смена настройки не подтверждена/).waitFor();
    assert.equal(await tts.inputValue(), 'other');
    assert.deepEqual(writes, [
      ['PUT', '/settings/voice', 'whisper'],
      ['PUT', '/settings/tts', 'other'],
      ['PUT', '/settings/tts', 'piper'],
    ]);
    await button('Обновить').click();
    await model.selectOption('beta');
    await visible('Меняю модель…');
    assert.deepEqual({...settings, requestId:null}, {type:'settings', id:1, harness:'opencode', model:'beta', reasoning:null, requestId:null});
    session.model = 'beta';
    publish();
    send({type:'reply', requestId:settings.requestId});
    await button('Каскад Beta').waitFor();
    await model.selectOption('alpha');
    await visible('Меняю модель…');
    assert.equal(settings.model, 'alpha');
    send({type:'error', requestId:settings.requestId, message:'private-script'});
    await visible('Смена модели не подтверждена. Проверьте текущую модель.');
    assert.equal(await model.inputValue(), 'beta');
    assert.equal(requests, 1);
    await button('Назад').click();
    await page.evaluate(() => window.deny = true);
    await button('Позвонить').click();
    await page.getByText(/Разрешите доступ к микрофону в настройках/).waitFor();
    await page.evaluate(() => window.deny = false);
    await button('Включить микрофон').click();
    await button('Выключить микрофон').waitFor();
    await button('Выключить микрофон').click();
    await stopped();
    await page.evaluate(() => window.delayMedia = true);
    await button('Включить микрофон').click();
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
  await check(false, 390, 'android', 'Прокрути вниз в YouTube');
  for (const width of [320, 390, 1280]) await check(false, width, 'hangup');
  await check(true, 320, 'delegate', ['Передай в чат.', 'Привет!']);
  await check(true, 320, 'delegate', 'Передай в чат: Привет!');
  await check(true, 390, 'send', 'Передай в чат: Привет!');
  await check(true, 390, 'cancel', 'В чат Привет!');
  await check(true, 390, 'disconnect', 'В чат: Привет!');
  await check(true, 390, 'speech', 'Расскажи про вход в чат');
  for (const width of [320, 390, 1280]) {
    await check(false, width);
    await check(true, width);
  }
} finally { await browser.close(); }
