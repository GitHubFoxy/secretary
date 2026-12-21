// node browser-tests/apk-update.cjs <временная сборка> [снимок.png]
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');

async function profile(browser, native, plugin) {
  const page = await browser.newPage({ viewport: { width: 360, height: 740 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(4000);
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/' || pathname.startsWith('/assets/') || pathname === '/build-version.json')
      return route.fulfill({ path: path.join(process.argv[2], pathname === '/' ? 'index.html' : pathname) });
    return route.fulfill({ json: {} });
  });
  await page.routeWebSocket('**/*', ws => {
    const send = event => ws.send(JSON.stringify(event));
    ws.onMessage(data => send({ type: 'reply', requestId: JSON.parse(data).requestId, messages: [], queue: [] }));
    send({ type: 'hello' });
    send({ type: 'sessions', sessions: [{ id: 1, secretary: true, internal: true, name: 'Secretary', harness: 'codex' }] });
  });
  await page.addInitScript(({ native, plugin }) => {
    if (native) window.androidBridge = {};
    window.calls = [];
    const methods = ['current', 'check', 'install'].map(name => ({ name, rtype: 'promise' }));
    window.Capacitor = {
      PluginHeaders: plugin ? [{ name: 'ApkUpdate', methods }] : [],
      async nativePromise(name, method, options) {
        if (name !== 'ApkUpdate') throw Error(name);
        calls.push([method, options]);
        if (method === 'current') return { versionName: '1.0', versionCode: 12 };
        if (method === 'check') return window.release;
        if (window.failure) throw Error(window.failure);
        return { status: window.statusMock };
      },
    };
  }, { native, plugin });
  await page.goto('http://localhost/');
  await page.getByLabel('Список сессий').click();
  await page.getByTitle('Настройки', { exact: true }).click();
  await page.getByText('Это устройство').waitFor();
  const item = page.getByText('Обновление приложения');
  if (!native || !plugin) {
    assert.equal(await item.count(), 0);
    return;
  }
  await item.click();
  await page.getByText('1.0 (код 12)').waitFor();
  assert.deepEqual(await page.evaluate(() => calls.map(([method]) => method)), ['current']);
  const check = page.getByRole('button', { name: 'Проверить обновления' });
  await check.click();
  await page.getByText(/Не удалось проверить/).waitFor();
  await page.evaluate(() => window.release = { available: false });
  await check.click();
  await page.getByText('Обновлений нет.').waitFor();
  const sha256 = 'a'.repeat(64);
  await page.evaluate(sha256 => window.release = { available: true, versionName: '1.1', versionCode: 13, sha256 }, sha256);
  await check.click();
  await page.getByText('1.1 (код 13)').waitFor();
  const install = page.getByRole('button', { name: 'Установить' });
  await page.evaluate(() => window.statusMock = 'permission');
  await install.click();
  await page.getByText(/Разрешите установку/).waitFor();
  if (process.argv[3]) await page.screenshot({ path: process.argv[3] });
  await page.evaluate(() => window.statusMock = 'installer');
  await install.click();
  await page.getByText(/Открыт установщик/).waitFor();
  assert.deepEqual(await page.evaluate(() => calls.filter(([m]) => m === 'install')),
    [['install', { sha256 }], ['install', { sha256 }]]);
  for (const reason of ['Пакет или подпись APK не совпадает с установленным приложением', 'Не удалось получить обновление. Проверьте подключение и свободное место']) {
    await page.evaluate(message => window.failure = message, reason);
    await install.click();
    await page.getByText(reason, { exact: true }).waitFor();
  }
  await page.evaluate(() => delete window.release.sha256);
  await check.click();
  await page.getByText(/Не хватает данных/).waitFor();
  assert.equal(await install.count(), 0);
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium' });
  try {
    await profile(browser, false, true);
    await profile(browser, true, false);
    await profile(browser, true, true);
  } finally {
    await browser.close();
  }
})();
