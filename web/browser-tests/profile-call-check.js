// Из web/ запустить PLAYWRIGHT=/path/to/playwright-core/index.mjs node browser-tests/profile-call-check.js
import assert from 'node:assert/strict';
import { createServer } from 'vite';
const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright-core');
const server = await createServer({server:{host:'127.0.0.1', port:0, open:false}});
const browser = await chromium.launch({executablePath:'/usr/bin/chromium'});
try {
  await server.listen();
  const page = await browser.newPage();
  page.setDefaultTimeout(5000); page.setDefaultNavigationTimeout(90000);
  page.on('pageerror', console.error);
  const writes = [];
  const option = id => ({id, label:id, available:true});
  let engine = 'first';
  await page.route('**/*', route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === '/') return route.fulfill({contentType:'text/html', body:`
      <script type="module" src="/browser-tests/profile-call.js"></script><body></body>`});
    if (req.method() === 'PUT') {
      writes.push([path, req.postData()]);
      if (path === '/settings/tts') engine = req.postData();
      return route.fulfill({status:204});
    }
    if (path === '/voice/options') return route.fulfill({json:{
      asr:{selected:'stream', options:[{...option('stream'), streaming:true}, option('local')]},
      tts:{selected:engine, voice:'a', options:[option('first'), {...option('second'), voices:[option('a'), option('b')]}]},
    }});
    if (path === '/settings/specialist-model') return route.fulfill({body:'null'});
    if (path === '/model-details') return route.fulfill({json:[{id:'one'}, {id:'two'}]});
    return route.continue();
  });
  const url = server.resolvedUrls.local[0];
  const open = async query => {
    await page.goto(url + query);
    await page.locator('button[aria-expanded=false]').click();
  };
  const direct = page.getByRole('button', {name:'Прямой голос', exact:true});
  await open('?active');
  assert.equal(await page.evaluate(() => window.asr.streaming), true);
  await page.getByText(/Идёт звонок/).waitFor();
  await page.getByLabel('Модель').waitFor();
  assert.equal(await page.locator('select:enabled').count(), 0);
  assert(await direct.isDisabled());
  await open('');
  await page.getByLabel('Распознавание').selectOption('local');
  await page.getByLabel('Озвучка').selectOption('second');
  await page.getByLabel('Голос').selectOption('b');
  await page.getByLabel('Модель').selectOption('two');
  await page.getByText(/Смена модели не подтверждена/).waitFor();
  assert.equal(await page.evaluate(() => window.chosen), 'two');
  assert.deepEqual(writes, [['/settings/voice','local'],['/settings/tts','second'],['/settings/tts-voice','b']]);
  await direct.click();
  await page.getByLabel('Голос').selectOption('B');
  await open('?active');
  const cascade = page.getByRole('button', {name:'Каскад', exact:true});
  assert(await cascade.isDisabled());
  assert.equal(await page.getByLabel('Голос').inputValue(), 'B');
  assert.equal(await page.locator('select:enabled').count(), 0);
  await open('');
  await page.evaluate(() => { Storage.prototype.removeItem = () => { throw Error(); }; });
  await cascade.click();
  await page.getByText(/Не удалось сохранить режим/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.savedRoute()), {id:'direct',voice:'B'});
  await open('');
  await cascade.click();
  await page.getByLabel('Распознавание').waitFor();
  assert.equal(await page.evaluate(() => window.savedRoute().id), '');
} finally {
  await browser.close();
  await server.close();
}
