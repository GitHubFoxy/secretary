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
  const voice = field('Голос');
  await page.goto(url);
  await page.getByText(/предпрослушивание недоступно/).waitFor();
  await voice.selectOption('B');
  await page.goto(url + '?active');
  await page.getByText(/Идёт звонок/).waitFor();
  assert(await button('Cascade').isDisabled());
  assert.equal(await voice.inputValue(), 'B');
  assert.equal(await page.locator('select:enabled').count(), 0);
  await page.goto(url);
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw Error(); }; });
  await button('Cascade').click();
  await page.getByText(/Не удалось сохранить режим/).waitFor();
  assert.equal(await voice.inputValue(), 'B');
  await page.goto(url);
  await button('Cascade').click();
  await field('Распознавание (ASR)').selectOption('second');
  await field('Модель (LLM)').selectOption('two');
  await field('Озвучка (TTS)').selectOption('other');
  await voice.selectOption('c');
  const model = {mode:'cascade',asr:'second',llm:'two',tts:'other'};
  assert.deepEqual(await page.evaluate(() => savedRoute()), {id:model,voice:'c'});
  assert.deepEqual(await page.evaluate(() => previews), []);
  await page.getByText(/списать деньги/).waitFor();
  await button('Прослушать голос').click();
  await button('Прослушать голос').waitFor();
  assert.equal(await page.getByText(/Образец недоступен/).count(),0);
  await voice.selectOption('b');
  await button('Прослушать голос').click();
  await page.getByText(/Образец недоступен/).waitFor();
  assert.deepEqual(await page.evaluate(() => previews), [['other','c'],['other','b']]);
  await page.goto(url + '?call');
  await page.getByText('Слушаю').waitFor();
  assert.deepEqual(await page.evaluate(() => starts), [{model,voice:'b'}]);
  assert.deepEqual(await page.evaluate(() => volumeEvents), ['start']);
  await page.evaluate(() => speak());
  await page.waitForFunction(() => frames > 0);
  assert(await field('Cascade').isDisabled());
  await page.waitForFunction(() => window.turnId);
  assert(await field('Cascade').isDisabled());
  await page.evaluate(() => receive({kind:'done', turnId}));
  await field('Cascade').selectOption('one');
  await page.waitForFunction(() => starts.length === 2);
  assert.deepEqual(await page.evaluate(() => starts[1]), {model:{...model,llm:'one'},voice:'b'});
  await page.getByText('Слушаю').waitFor();
  await button('Завершить звонок').click();
  assert.deepEqual(await page.evaluate(() => volumeEvents), ['start','stop','start','stop']);
  assert.deepEqual(writes, []);
} finally {
  await browser.close();
  await server.close();
}
