// node browser-tests/downloads.js <временная сборка Vite> [каталог снимков]
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';

test('индикатор открывает Загрузки, отмена закрывает только один HTTP-поток', async t => {
  const size = 8 * 1024 * 1024;
  const files = ['Helium 1.6.9.apk', 'Отчёт за декабрь.pdf'].map((name,i) =>
    ({name, id:crypto.randomUUID(), file:true, type:i ? 'application/pdf' : 'application/vnd.android.package-archive', size}));
  const requests = [];
  let mode = 'slow';
  const server = createServer((req, res) => {
    const file = files.find(f => req.url === '/files/' + f.id + '/' + encodeURIComponent(f.name) + '?download');
    if (!file || req.headers.cookie !== 'session=test' || req.headers['x-secretary-host'] !== 'test')
      return res.writeHead(403).end();
    const row = {name:file.name, bytes:0, closed:Promise.withResolvers()};
    requests.push(row);
    res.writeHead(200, {'Content-Disposition':'attachment', 'Content-Length':size, 'Content-Type':file.type});
    const timer = setInterval(() => {
      if (mode === 'offline' && row.bytes > 0) return res.destroy();
      if (res.writableNeedDrain) return;
      row.bytes += 65536;
      res.write(Buffer.alloc(65536));
      if (row.bytes === size) res.end();
    }, mode === 'slow' ? 200 : 10);
    res.on('close', () => { clearInterval(timer); row.closed.resolve(row.bytes); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM || '/usr/bin/chromium', args:['--disable-background-networking','--no-proxy-server']});
  t.after(() => browser.close());
  const page = await browser.newPage({serviceWorkers:'block', viewport:{width:950,height:690}});
  page.setDefaultTimeout(60000);
  await page.context().addCookies([{url:origin, name:'session', value:'test', httpOnly:true}]);
  await page.route('**/*', route => {
    const {pathname} = new URL(route.request().url());
    if (pathname.startsWith('/files/')) return route.continue();
    if (pathname === '/' || pathname.startsWith('/assets/') || pathname === '/build-version.json')
      return route.fulfill({path:join(process.argv[2], pathname === '/' ? 'index.html' : pathname)});
    return route.fulfill({json:{}});
  });
  await page.routeWebSocket('**/ws', ws => {
    const emit = data => ws.send(JSON.stringify(data));
    ws.onMessage(raw => {
      const {requestId, type} = JSON.parse(raw);
      emit({type:'reply',requestId,...type === 'read' ? {messages:[{kind:'agent',cursor:1,files}],queue:[]} : {text:''}});
    });
    emit({type:'hello', replyHost:'test', replyCursor:1});
    emit({type:'sessions',sessions:[{id:1, secretary:true,harness:'codex',status:'idle'}]});
  });
  await page.goto(origin);
  const shot = name => process.argv[3] && page.screenshot({path:join(process.argv[3],name+'.png')});
  const button = name => page.getByRole('button',{name});
  const apk = button(/Скачать Helium/);
  await apk.waitFor();
  await shot('1-before');
  await apk.click();
  const indicator = button(/Открыть загрузки, Helium.*[1-9]\d%/);
  await indicator.waitFor();
  await button(/Скачать Отчёт/).click();
  await button(/Открыть загрузки, Отчёт.*[1-9]%/).waitFor();
  assert.equal(await button(/Отменить скачивание/).count(),0);
  await shot('2-progress');
  await indicator.click();
  const cancel = button(/Отменить скачивание Helium/);
  await cancel.waitFor();
  await shot('3-manager');
  await cancel.click();
  await cancel.waitFor({state:'hidden'});
  const [first, second] = requests;
  const stopped = await first.closed.promise;
  assert(stopped > 0 && stopped < size);
  const previous = second.bytes;
  await shot('4-cancelled');
  await button(/^Назад$/).click();
  await apk.waitFor();
  await shot('5-after');
  await button(/Открыть загрузки, Отчёт.*[1-9]\d%/).click();
  assert(second.bytes > previous);
  await button(/Отменить скачивание Отчёт/).click();
  await second.closed.promise;
  await button(/^Назад$/).click();
  mode = 'offline';
  await apk.click();
  await page.getByText('Не удалось скачать файл').waitFor();
  mode = 'retry';
  const download = page.waitForEvent('download');
  await apk.click();
  const saved = await download;
  assert.equal(saved.suggestedFilename(), files[0].name);
  assert.equal(await saved.failure(), null);
  assert.equal(requests.length,4);
  assert.equal(requests[3].bytes,size);
  await shot('6-retry');
  console.log(requests.map(({name,bytes}) => ({name,bytes})));
});
