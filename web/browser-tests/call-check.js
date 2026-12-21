// PLAYWRIGHT=/path/to/playwright-core/index.mjs node web/browser-tests/call-check.js /tmp/call-build
import assert from 'node:assert/strict';
import { join } from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright-core');
const browser = await chromium.launch({executablePath:'/usr/bin/chromium', args:['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']});

async function check(sheet) {
  const page = await browser.newPage({viewport:sheet ? {width:375,height:720} : {width:1280,height:800}, isMobile:sheet, serviceWorkers:'block'});
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => { errors.push(e); console.error(e); });
  const session = {id:1, secretary:true, harness:'opencode', model:'alpha', status:'idle', reasoning:'low'};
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
  const catalog = Promise.withResolvers();
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname !== '127.0.0.1') return route.abort();
    const path = url.pathname;
    if (path === '/' || path.startsWith('/assets/') || path === '/build-version.json')
      return route.fulfill({path:join(process.argv[2], path === '/' ? 'index.html' : path)});
    if (path === '/voice') return route.fulfill({status:500, body:'private-script'});
    if (path === '/model-details') {
      requests++;
      await catalog.promise;
      return route.fulfill({json:sheet ? [{id:'alpha'}] : [{id:'alpha'}, {id:'beta'}]});
    }
    return route.fulfill({json:{}});
  });
  await page.addInitScript(sheet => {
    window.SecretaryOverlay = {openApp:() => window.chatOpened = true};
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
  }, sheet);
  const button = name => page.getByRole('button', {name, exact:true});
  const visible = text => page.getByText(text, {exact:true}).waitFor();
  const stopped = () => page.waitForFunction(() => tracks.length && tracks.every(t => t.readyState === 'ended'));
  await page.goto('http://127.0.0.1:5187/' + (sheet ? '?overlay' : ''));
  if (!sheet) await button('Позвонить').click();
  await button('Выключить микрофон').waitFor();
  assert.equal(requests, 0);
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
    await visible('Не удалось распознать речь. Повторите или напишите в чат.');
    await page.reload();
    await button('Выключить микрофон').waitFor();
    send({type:'speech_error', message:'private-script'});
    await visible('Озвучка недоступна. Прочитайте ответ в чате.');
    await button('Завершить звонок и открыть чат').click();
    await page.waitForFunction(() => window.chatOpened);
  } else {
    session.status = 'running';
    publish();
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
  await stopped();
  assert(!(await page.locator('body').innerText()).includes('private-script'));
  assert.deepEqual(errors, []);
  await page.close();
  console.log(sheet ? 'sheet OK' : 'full OK');
}
try { await check(false); await check(true); } finally { await browser.close(); }
