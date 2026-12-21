// PLAYWRIGHT=/path/to/playwright-core/index.mjs node web/browser-tests/call-check.js /tmp/call-build
import assert from 'node:assert/strict';
import { join } from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright-core');
const browser = await chromium.launch({executablePath:'/usr/bin/chromium', args:['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']});

async function checkSignal(page, selector = 'header .signal:visible') {
  const dot = page.locator(selector).last();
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

async function check(sheet, width) {
  const page = await browser.newPage({viewport:{width,height:width === 320 ? 568 : 800}, isMobile:width < 600, serviceWorkers:'block'});
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => { errors.push(e); console.error(e); });
  const session = {id:1, secretary:true, harness:'opencode', model:'alpha', status:'idle', reasoning:'low'};
  const writes = [];
  let requests = 0, socket, settings;
  const send = message => socket.send(JSON.stringify(message));
  const publish = () => send({type:'sessions', sessions:[session]});
  await page.routeWebSocket('**/*', ws => {
    socket = ws;
    ws.onMessage(data => {
      const cmd = JSON.parse(data);
      if (cmd.type === 'settings') { settings = cmd; return; }
      send({type:'reply', requestId:cmd.requestId, text:'', draft:'', messages:[], queue:[], apps:[], notes:[]});
    });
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
    if (path === '/voice/options') return route.fulfill({json:{
      asr:{selected:'gigaam', options:[{id:'gigaam', label:'GigaAM', available:true}, {id:'whisper', label:'Whisper', available:true}]},
      tts:{selected:'piper', options:[{id:'piper', label:'Piper', available:true}, {id:'other', label:'Другой', available:true}, {id:'missing', label:'Нет голоса', available:false}]},
    }});
    if (path === '/settings/voice' && width === 320) {
      if (route.request().method() === 'POST') return route.fulfill({status:405});
      if (route.request().method() === 'PUT') {
        writes.push([path, route.request().postData()]);
        return route.fulfill({status:204});
      }
    }
    if (['/settings/voice', '/settings/tts'].includes(path) && route.request().method() === 'POST') {
      const data = route.request().postDataJSON();
      writes.push([path, data]);
      return route.fulfill({status:data.engine === 'other' ? 400 : 204});
    }
    if (path === '/voice') { await recognition.promise; return route.fulfill({status:500, body:'private-script'}); }
    if (path === '/model-details') {
      requests++;
      await catalog.promise;
      return route.fulfill({json:sheet ? [{id:'alpha'}] : [{id:'alpha'}, {id:'beta'}]});
    }
    return route.fulfill({json:{}});
  });
  await page.addInitScript(({sheet, width}) => {
    if (width !== 320) window.SecretaryOverlay = {openApp:() => window.chatOpened = true};
    window.tracks = [];
    const media = navigator.mediaDevices;
    const get = media.getUserMedia.bind(media);
    media.getUserMedia = async options => {
      if (window.deny) throw new DOMException('private-script', 'NotAllowedError');
      let stream;
      if (sheet && !window.tone) {
        const context = window.tone = new AudioContext();
        const output = context.createMediaStreamDestination();
        const tone = context.createOscillator();
        tone.connect(output);
        tone.start(context.currentTime + 0.2);
        tone.stop(context.currentTime + 0.9);
        stream = output.stream;
      } else stream = await get(options);
      window.tracks.push(...stream.getTracks());
      if (window.delayMedia) await new Promise(resolve => window.releaseMedia = resolve);
      return stream;
    };
  }, {sheet, width});
  const button = name => page.getByRole('button', {name, exact:true});
  const visible = text => page.getByText(text, {exact:true}).waitFor();
  const stopped = () => page.waitForFunction(() => tracks.length && tracks.every(t => t.readyState === 'ended'));
  await page.goto('http://127.0.0.1:5187/' + (sheet ? '?overlay' : ''));
  if (!sheet) {
    await button('Позвонить').waitFor();
    await checkSignal(page);
    await button('Позвонить').hover();
    await page.mouse.down();
    assert.equal(await button('Позвонить').evaluate(el => getComputedStyle(el).opacity), '0.65');
    await page.mouse.up();
  }
  await button('Выключить микрофон').waitFor();
  await checkSignal(page);
  await checkSignal(page, 'section[aria-label="Звонок с Secretary"] div.signal');
  const levels = await page.locator('.mic-level:visible').evaluateAll(nodes => nodes.map(el => {
    const sample = level => {
      el.style.setProperty('--level', level);
      const boxes = [el, ...el.children].map(node => node.getBoundingClientRect().toJSON());
      return {boxes, filter:getComputedStyle(el).filter};
    };
    return [sample('0'), sample('1')];
  }));
  assert(levels.length > 0);
  for (const [quiet, loud] of levels) {
    assert.deepEqual(quiet.boxes, loud.boxes);
    assert.notEqual(quiet.filter, loud.filter);
  }
  assert.equal(requests, 0);
  const call = page.getByRole('region', {name:'Звонок с Secretary'});
  const asr = call.getByRole('combobox', {name:'Распознавание'});
  const tts = call.getByRole('combobox', {name:'Озвучка'});
  await asr.waitFor();
  assert.deepEqual(await call.boundingBox(), {x:0, y:0, ...page.viewportSize()});
  assert(await call.evaluate(el => {
    const pane = el.querySelector('.overflow-y-auto');
    return getComputedStyle(el.parentElement).backgroundColor !== 'rgba(0, 0, 0, 0)' &&
      pane.scrollWidth === pane.clientWidth && pane.scrollHeight === pane.clientHeight;
  }));
  assert(await tts.locator('option[value=missing]').isDisabled());
  if (!sheet) {
    await visible('Слушаю');
    send({type:'speech_start'});
    send({type:'speech_audio', rate:16000, data:Buffer.alloc(32000).toString('base64')});
    await visible('Озвучиваю');
    send({type:'speech_cancel'});
    await visible('Слушаю');
    await asr.selectOption('whisper');
    await page.waitForFunction(() => document.querySelector('select').value === 'whisper');
    await tts.selectOption('other');
    await visible('Смена настройки не подтверждена.');
    assert.equal(await tts.inputValue(), 'piper');
    assert.deepEqual(writes, [['/settings/voice', width === 320 ? 'whisper' : {model:'whisper'}], ['/settings/tts', {engine:'other'}]]);
    await button('Обновить').click();
  }
  if (!sheet) {
    await button('Свернуть звонок').click();
    await button('Развернуть звонок').click();
    assert.deepEqual(await page.evaluate(() => tracks.map(t => t.readyState)), ['live']);
  }
  await button('Модель звонка, alpha').click();
  await visible('Загружаю модели…');
  catalog.resolve();
  if (sheet) {
    await visible('Доступна одна модель');
    await visible('Распознаю речь');
    recognition.resolve();
    await visible('Не удалось распознать речь. Повторите или напишите в чат.');
    await page.reload();
    await button('Выключить микрофон').waitFor();
    send({type:'speech_error', message:'private-script'});
    await visible('Озвучка недоступна. Прочитайте ответ в чате.');
    await button('Завершить звонок и открыть чат').click();
    if (width === 320) await page.waitForURL('http://127.0.0.1:5187/');
    else await page.waitForFunction(() => window.chatOpened);
  } else {
    session.status = 'running';
    publish();
    await visible('Готовлю ответ');
    await visible('Сменить модель можно после ответа');
    assert(await button('beta').isDisabled());
    session.status = 'idle';
    publish();
    await button('beta').click();
    await visible('Меняю модель…');
    assert.deepEqual({...settings, requestId:null}, {type:'settings', id:1, harness:'opencode', model:'beta', reasoning:null, requestId:null});
    session.model = 'beta';
    publish();
    send({type:'reply', requestId:settings.requestId});
    await visible('Модель изменена');
    await button('Завершить звонок').click();
    await stopped();
    await page.evaluate(() => window.deny = true);
    await button('Позвонить').click();
    await page.getByText(/Разрешите доступ к микрофону в настройках/).waitFor();
    await button('Модель звонка, beta').click();
    await button('alpha').waitFor();
    assert.equal(requests, 1);
    await button('alpha').click();
    await visible('Меняю модель…');
    send({type:'error', requestId:settings.requestId, message:'private-script'});
    await visible('Смена модели не подтверждена. Проверьте текущую модель.');
    await page.evaluate(() => window.deny = false);
    await button('Включить микрофон').click();
    await button('Выключить микрофон').waitFor();
    await button('Выключить микрофон').click();
    await stopped();
    await page.evaluate(() => window.delayMedia = true);
    await button('Включить микрофон').click();
    await page.waitForFunction(() => !!window.releaseMedia);
    await button('Завершить звонок').click();
    await page.evaluate(() => { window.delayMedia = false; window.releaseMedia(); });
    await stopped();
    await button('Позвонить').click();
    await button('Выключить микрофон').waitFor();
    await socket.close();
    await stopped();
    await button('Включить микрофон').waitFor();
  }
  if (!sheet || width !== 320) await stopped();
  assert(!(await page.locator('body').innerText()).includes('private-script'));
  assert.deepEqual(errors, []);
  await page.close();
  console.log(width, sheet ? 'overlay OK' : 'full OK');
}
try {
  for (const width of [320, 390, 1280]) {
    await check(false, width);
    await check(true, width);
  }
} finally { await browser.close(); }
