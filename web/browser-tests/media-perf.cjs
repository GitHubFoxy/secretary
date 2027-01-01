// In an isolated checkout with web/dist built, run from the root:
// mkdir bench
// ffmpeg -f lavfi -i testsrc2=s=3840x2160 -frames:v 1 -q:v 2 bench/p.jpg
// ffmpeg -f lavfi -i sine=frequency=340:duration=15 -ar 48000 -ac 2 bench/a.wav
// ffmpeg -f lavfi -i testsrc2=s=1280x720:r=15 -i bench/a.wav -t 8 -threads 3 -c:v libvpx -speed 8 -deadline realtime -b:v 2M -c:a libopus bench/v.webm
// node web/browser-tests/media-perf.cjs
const { chromium } = require('playwright-core');
const fs = require('node:fs'),
  http = require('node:http'),
  assert = require('node:assert/strict');
const files = ['p.jpg', 'a.wav', 'v.webm'].map((name, i) => ({
  name,
  id: String(i),
  type: ['image/jpeg', 'audio/wav', 'video/webm'][i],
  size: fs.statSync('bench/' + name).size,
}));
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const file = files.find((f) => url.pathname.endsWith('/' + f.name));
  const path = file
    ? 'bench/' + file.name
    : url.pathname.startsWith('/src/')
      ? 'web' + url.pathname
      : 'web/dist' + (url.pathname === '/' ? '/index.html' : url.pathname);
  if (!fs.existsSync(path) || !fs.statSync(path).isFile()) {
    res.writeHead(404);
    res.end();
    return;
  }
  const start = Number(req.headers.range?.match(/bytes=(\d+)/)?.[1] || 0);
  const size = fs.statSync(path).size;
  res.writeHead(req.headers.range ? 206 : 200, {
    'Content-Type':
      file?.type ||
      { js: 'application/javascript', css: 'text/css', html: 'text/html' }[path.split('.').pop()] ||
      'application/octet-stream',
    'Content-Length': size - start,
    'Cache-Control': 'no-store',
    ...(req.headers.range ? { 'Content-Range': `bytes ${start}-${size - 1}/${size}` } : {}),
  });
  const stream = fs.createReadStream(path, { start });
  res.on('close', () => stream.destroy());
  stream.pipe(res);
});
async function run(browser) {
  const url = 'http://127.0.0.1:' + server.address().port;
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  await page.goto(url + '/src/voice.js' + (process.argv[2] ? '?quick' : ''));
  const measurements = await page.evaluate(async () => {
    const { prepareImage } = await import('/src/prepare-image.js');
    const { prepareVideo } = await import('/src/prepare-video.js');
    const { wavFromRecording } = await import('/src/voice.js');
    const [p, a, v] = await Promise.all(
      ['p.jpg', 'a.wav', 'v.webm'].map(async (name) => (await fetch('/' + name)).blob()),
    );
    const out = [];
    for (let i = 0; i < (location.search ? 1 : 20); i++) {
      for (const [type, fn] of Object.entries({
        photo: async () =>
          (await Promise.all(Array.from({ length: 4 }, () => prepareImage(p)))).reduce((n, r) => n + r.data.length, 0),
        audio: async () => (await wavFromRecording([a])).byteLength,
        video: async () =>
          (await prepareVideo(v, 2, async () => Response.json({ text: 'тест' }))).frames.reduce(
            (n, r) => n + r.data.length,
            0,
          ),
      })) {
        const t = performance.now(),
          size = await fn();
        out.push({ type, ms: Math.round(performance.now() - t), size, heap: performance.memory?.usedJSHeapSize });
      }
    }
    return out;
  });
  console.log(JSON.stringify(measurements));
  await page.routeWebSocket('**/*', (ws) => {
    ws.onMessage((data) => {
      const { type, requestId } = JSON.parse(data);
      const messages = Array.from({ length: 10 }, (_, i) => ({
        kind: 'agent',
        cursor: i + 1,
        text: 'Материалы ' + (i + 1),
        files: files.map((f) => ({ ...f, id: i + '-' + f.id })),
      }));
      ws.send(
        JSON.stringify({
          type: 'reply',
          requestId,
          ...(type === 'read' ? { messages, queue: [], hasMore: false } : { text: '' }),
        }),
      );
    });
    ws.send(JSON.stringify({ type: 'hello', replyHost: 'test', replyCursor: 10 }));
    ws.send(
      JSON.stringify({ type: 'sessions', sessions: [{ id: 1, secretary: true, harness: 'codex', status: 'idle' }] }),
    );
  });
  const c = await page.context().newCDPSession(page);
  await c.send('Network.enable');
  await c.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 100,
    downloadThroughput: 1500000,
    uploadThroughput: 300000,
  });
  const requests = {},
    bytes = {};
  c.on('Network.requestWillBeSent', (e) => {
    if (e.request.url.includes('/files/')) requests[e.requestId] = e.request.url.split('.').pop();
  });
  c.on('Network.dataReceived', (e) => {
    const k = requests[e.requestId];
    if (k) bytes[k] = (bytes[k] || 0) + e.dataLength;
  });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.locator('audio').last().waitFor({ state: 'attached' });
  await page.waitForTimeout(3000);
  console.log(JSON.stringify({ requests: Object.values(requests), bytes }));
  assert.equal(Object.values(requests).filter((ext) => ext === 'wav' || ext === 'webm').length, 0);
  assert.ok(Object.values(requests).length < 10);
  await page.screenshot({ path: 'bench/gallery.png' });
  for (const tag of ['audio', 'video']) {
    const m = page.locator(tag).last();
    const player = m.locator(tag === 'video' ? '../..' : '..');
    await player.getByText('Показать длительность').click();
    const slider = player.getByRole('slider');
    await slider.waitFor();
    await player.getByRole('button', { name: 'Воспроизвести', exact: true }).click();
    await page.waitForFunction((tag) => [...document.querySelectorAll(tag)].at(-1).currentTime > 0.1, tag);
    await player.getByRole('button', { name: 'Пауза', exact: true }).click();
    await slider.click({ position: { x: 80, y: 5 } });
    await page.waitForFunction((tag) => [...document.querySelectorAll(tag)].at(-1).currentTime > 1, tag);
    await slider.press('Home');
    await page.waitForFunction((tag) => [...document.querySelectorAll(tag)].at(-1).currentTime < 0.1, tag);
    await player.scrollIntoViewIfNeeded();
    await page.screenshot({ path: 'bench/' + tag + '.png' });
  }
  await page.close();
}
server.listen(0, '127.0.0.1', async () => {
  const b = await chromium.launch({
    executablePath: '/usr/bin/chromium',
    args: ['--no-sandbox', '--enable-precise-memory-info'],
  });
  try {
    await run(b);
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    await b.close();
    server.close();
  }
});
