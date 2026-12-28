// Из web/ запустить PLAYWRIGHT=/path/to/playwright-core/index.mjs node browser-tests/profile-call-check.js
import assert from 'node:assert/strict';
import { createServer } from 'vite';
const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright-core');
const server = await createServer({server:{host:'127.0.0.1', port:0, open:false}});
const browser = await chromium.launch({executablePath:'/usr/bin/chromium', args:['--autoplay-policy=no-user-gesture-required']});
try {
  await server.listen();
  const page = await browser.newPage();
  page.setDefaultTimeout(15000); page.setDefaultNavigationTimeout(90000);
  page.on('pageerror', console.error);
  let acceptRoute = false;
  const confirmations = [];
  page.on('dialog', async dialog => {
    confirmations.push(dialog.message());
    if (acceptRoute) await dialog.accept();
    else await dialog.dismiss();
  });
  const writes = [];
  await page.route('**/*', route => {
    const req = route.request();
    const {hostname,pathname} = new URL(req.url());
    if (hostname !== '127.0.0.1') return route.abort();
    if (pathname === '/') return route.fulfill({contentType:'text/html', body:`
      <script type="module" src="/browser-tests/profile-call.js"></script><body></body>`});
    if (req.method() === 'PUT' || pathname === '/voice/options' || pathname === '/model-details') {
      writes.push(pathname);
      return route.abort();
    }
    if (pathname === '/settings/specialist-model') return route.fulfill({body:'null'});
    return route.continue();
  });
  const url = server.resolvedUrls.local[0];
  const button = name => page.getByRole('button', {name, exact:true});
  const field = name => page.getByRole('combobox', {name, exact:true});
  const voice = button('Голос');
  async function pick(label, value) {
    await button(label).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', {name:new RegExp(value+'$')}).click();
  }
  async function checkMutedPlayback(id, legacy = false) {
    const before = await page.evaluate(() => ({events:volumeEvents, count:pcmStarts}));
    if (!legacy) await page.evaluate(() => SecretaryCallAudio.onmessage({data:'interrupted'}));
    await button('Выключить микрофон').click();
    await button('Включить микрофон').waitFor();
    assert.deepEqual(await page.evaluate(() => volumeEvents), before.events);
    assert.equal(await page.evaluate(turnId => {
      if (!receive({kind:'answer', turnId})) return false;
      receive({kind:'audio', turnId, audio:btoa('\0\x10'.repeat(2400))});
      receive({kind:'done', turnId});
      return true;
    }, id), true);
    if (!legacy) {
      assert.equal(await page.evaluate(() => pcmStarts), before.count);
      await page.evaluate(() => SecretaryCallAudio.onmessage({data:'ready'}));
    }
    await page.waitForFunction(id => window.playedId === id, id);
    assert.equal(await page.evaluate(() => pcmStarts), before.count + 1);
    await button('Включить микрофон').click();
    await page.getByText('Слушаю').waitFor();
    assert.deepEqual(await page.evaluate(() => volumeEvents), before.events);
  }
  async function checkLayout(mode) {
    const picker = field('Модель ' + mode);
    await picker.waitFor();
    const label = picker.locator('..').locator('span');
    for (const element of [button('Native'), button('Cascade'), label, picker]) {
      const box = await element.boundingBox();
      assert(box.width > 0 && box.x >= 0 && box.x + box.width <= 320);
      assert(box.y >= 0 && box.y + box.height <= 568);
      assert(await element.evaluate(el => el.scrollWidth <= el.clientWidth));
    }
    const text = await label.boundingBox();
    assert(text.x + text.width <= (await picker.boundingBox()).x);
  }
  await page.setViewportSize({width:320,height:568});
  await page.goto(url + '?call&cascadeOnly');
  await button('Cascade').waitFor();
  assert(await button('Native').isDisabled());
  assert.deepEqual(await page.evaluate(() => starts), []);
  assert.deepEqual(await page.evaluate(() => volumeEvents), []);
  await button('Cascade').click();
  assert.deepEqual(await page.evaluate(() => starts), []);
  assert.match(confirmations[0], /ASR · Host.*LLM · Host.*TTS · Host.*Голос · a/s);
  acceptRoute = true;
  await button('Cascade').click();
  await page.getByText('Слушаю').waitFor();
  assert.deepEqual(await page.evaluate(() => starts), [{model:{mode:'cascade',asr:'first',llm:'one',tts:'cloud'},voice:'a'}]);
  await page.evaluate(() => localStorage.clear());
  await page.goto(url);
  await button('Native').click();
  await page.getByText(/Native используется для распознавания/).waitFor();
  await page.getByText(/предпрослушивание недоступно/).waitFor();
  await pick('Голос', 'cedar');
  await page.goto(url + '?active');
  await page.getByText(/Идёт звонок/).waitFor();
  assert(await button('Cascade').isDisabled());
  assert.match(await voice.textContent(), /cedar\s*$/);
  assert(await voice.isDisabled());
  await page.goto(url);
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw Error(); }; });
  assert.deepEqual(await page.evaluate(() => volumeEvents), []);
  await button('Cascade').click();
  await page.getByText(/Не удалось сохранить режим/).waitFor();
  assert.match(await voice.textContent(), /cedar\s*$/);
  await page.goto(url);
  assert.deepEqual(await page.evaluate(() => volumeEvents), []);
  await button('Cascade').click();
  await page.getByText(/В разговоре работают выбранные LLM и TTS/).waitFor();
  await pick('Распознавание (ASR)', 'second');
  await button('Модель (LLM)').click();
  const pag = page.getByRole('dialog',{name:'Модель (LLM)'});
  await pag.getByText('PAG на Host сохраняет запросы и ответы.').waitFor();
  await pag.getByRole('button',{name:'PAG 1',exact:true}).click();
  await pag.getByRole('searchbox').fill('QWEN');
  await pag.getByRole('button',{name:'PAG qwen3.8-flash',exact:true}).click();
  await page.reload();
  await button('Модель (LLM)').waitFor();
  assert.match(await button('Модель (LLM)').textContent(), /PAG.*qwen3/);
  assert.deepEqual(await page.evaluate(() => savedRoute()), {id:{mode:'cascade',asr:'second',llm:'voice-pag/qwen3.8-flash',tts:'cloud'},voice:'a'});
  await pick('Модель (LLM)', 'two');
  await pick('Озвучка (TTS)', 'other');
  await pick('Голос', 'c');
  const model = {mode:'cascade',asr:'second',llm:'two',tts:'other'};
  assert.deepEqual(await page.evaluate(() => savedRoute()), {id:model,voice:'c'});
  await page.reload();
  await button('Native').click();
  assert.match(await voice.textContent(), /cedar\s*$/);
  await button('Cascade').click();
  assert.deepEqual(await page.evaluate(() => savedRoute()), {id:model,voice:'c'});
  assert.deepEqual(await page.evaluate(() => previews), []);
  await page.getByText(/списать деньги/).waitFor();
  await button('Прослушать голос').click();
  await button('Прослушать голос').waitFor();
  assert.equal(await page.getByText(/Образец недоступен/).count(),0);
  await pick('Голос', 'b');
  await button('Прослушать голос').click();
  await page.getByText(/Образец недоступен/).waitFor();
  assert.deepEqual(await page.evaluate(() => previews), [['other','c'],['other','b']]);
  await page.goto(url + '?call&deny');
  await page.getByText(/Разрешите доступ к микрофону/).first().waitFor();
  assert.deepEqual(await page.evaluate(() => volumeEvents), []);
  await page.goto(url + '?call');
  await page.getByText('Слушаю').waitFor();
  assert.deepEqual(await page.evaluate(() => starts), [{model,voice:'b'}]);
  assert.deepEqual(await page.evaluate(() => volumeEvents), ['start']);
  await checkLayout('Cascade');
  await page.evaluate(() => speak());
  await page.waitForFunction(() => frames > 0);
  assert(await field('Модель Cascade').isDisabled());
  assert(await button('Native').isDisabled());
  await page.waitForFunction(() => window.turnId);
  assert(await field('Модель Cascade').isDisabled());
  assert(await button('Native').isDisabled());
  const shot = async name => {
    const {width} = page.viewportSize();
    const exit = await button('Завершить звонок').boundingBox();
    assert(exit.y + exit.height <= page.viewportSize().height - 12);
    if (process.env.CALL_SHOTS) {
      await page.mouse.move(0,0);
      await page.screenshot({path:process.env.CALL_SHOTS+'/'+name+'-'+width+'.png'});
    }
  };
  await page.getByText('Готовлю ответ').waitFor();
  await shot('thinking');
  await page.evaluate(() => receive({kind:'audio',turnId,audio:btoa('\0\x10'.repeat(24000))}));
  await page.getByText('Озвучиваю').waitFor();
  await shot('speaking');
  await page.evaluate(() => receive({kind:'done', turnId}));
  await page.getByText('Слушаю').waitFor();
  const diagnostics = page.getByRole('dialog',{name:'Диагностика звонка'});
  for (const [width,height] of [[320,568],[1280,800]]) {
    await page.setViewportSize({width,height});
    await page.waitForTimeout(650);
    assert(!/До звука|\d+ мс/.test(await page.locator('body').innerText()));
    await shot('listening');
    await button('Диагностика звонка').click();
    assert.match(await diagnostics.innerText(), /От конца речи.*мс.*От отправки.*мс/s);
    await shot('diagnostics');
    await page.keyboard.press('Escape');
    await diagnostics.waitFor({state:'hidden'});
    await button('Выключить микрофон').click();
    await page.getByText('Микрофон выключен').waitFor();
    await shot('muted');
    await button('Включить микрофон').click();
  }
  await page.setViewportSize({width:320,height:568});
  await field('Модель Cascade').selectOption('one');
  await page.waitForFunction(() => starts.length === 2);
  assert.deepEqual(await page.evaluate(() => starts[1]), {model:{...model,llm:'one'},voice:'b'});
  await page.getByText('Слушаю').waitFor();
  await checkMutedPlayback('cascade');
  await button('Native').click();
  await page.waitForFunction(() => starts.length === 3);
  assert.deepEqual(await page.evaluate(() => starts[2]), {model:'gpt-realtime-mini',voice:'cedar'});
  await page.getByText('Слушаю').waitFor();
  await checkLayout('Native');
  await checkMutedPlayback('native');
  await button('Cascade').click();
  await page.getByText('Слушаю').waitFor();
  assert.deepEqual(await page.evaluate(() => starts[3]), {model:{...model,llm:'one'},voice:'b'});
  await button('Выключить микрофон').click();
  await button('Native').click();
  await button('Cascade').click();
  assert.deepEqual(await page.evaluate(() => savedRoute()), {id:{...model,llm:'one'},voice:'b'});
  await button('Native').click();
  await button('Включить микрофон').waitFor();
  assert.equal(await page.evaluate(() => starts.length), 4);
  await button('Завершить звонок').click();
  assert.deepEqual(await page.evaluate(() => volumeEvents), ['start','stop','start','stop','start','stop','start','stop']);
  await page.goto(url + '?call&missingAsr');
  await page.getByText(/Сохранённые настройки Cascade недоступны/).waitFor();
  assert(await button('Cascade').isDisabled());
  await page.getByText('Слушаю').waitFor();
  assert.deepEqual(await page.evaluate(() => starts), [{model:'gpt-realtime-mini',voice:'cedar'}]);
  await page.goto(url + '?call&cascadeOnly');
  await page.getByText(/Сохранённая модель или голос недоступны/).waitFor();
  assert.deepEqual(await page.evaluate(() => starts), []);
  assert.deepEqual(await page.evaluate(() => savedRoute()), {id:'gpt-realtime-mini',voice:'cedar'});
  assert.deepEqual(await page.evaluate(() => volumeEvents), []);
  await button('Cascade').click();
  await button('Включить микрофон').click();
  await page.getByText('Слушаю').waitFor();
  assert.deepEqual(await page.evaluate(() => starts), [{model:{...model,llm:'one'},voice:'b'}]);
  await page.goto(url + '?call&legacy');
  await page.getByText('Слушаю').waitFor();
  assert.deepEqual(await page.evaluate(() => volumeEvents), ['start']);
  await checkMutedPlayback('legacy-cascade', true);
  await button('Native').click();
  await page.waitForFunction(() => starts.length === 2);
  await page.getByText('Слушаю').waitFor();
  assert.deepEqual(await page.evaluate(() => volumeEvents), ['start','stop']);
  await checkMutedPlayback('legacy-native', true);
  await button('Завершить звонок').click();
  assert.deepEqual(await page.evaluate(() => volumeEvents), ['start','stop']);
  assert.deepEqual(writes, []);
} finally {
  await browser.close();
  await server.close();
}
