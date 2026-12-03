import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { initOnboardingPage } from '../public/login-page.js';

// Поведенческие DOM-тесты страницы подключения: поднимаем jsdom с настоящим HTML
// и подставными fetch и Capacitor, проверяем состояние интерфейса, а не строки исходника.
const html = readFileSync(join(import.meta.dir, '..', 'public', 'setup.html'), 'utf8');

function page({ url = 'https://host.test/', capacitor = null, respond = async () => Response.json({ app: 'secretary' }) } = {}) {
  const dom = new JSDOM(html, { url });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  globalThis.history = dom.window.history;
  globalThis.sessionStorage = dom.window.sessionStorage;
  if (capacitor) dom.window.Capacitor = capacitor;
  const calls = [];
  initOnboardingPage({ fetchImpl: (request, options) => { calls.push([String(request), options]); return respond(request, options); } });
  return {
    dom,
    calls,
    respond(next) { respond = next; },
  };
}

const waitFor = async (check, ms = 1000) => {
  for (let waited = 0; !check(); waited += 10) {
    if (waited > ms) throw new Error('условие не выполнено за отведённое время');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};
const submit = (dom, form) => form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));

test('имя из ссылки только подставляется: шаг подтверждения остаётся', async () => {
  const p = page({ url: 'https://host.test/#name=Миша' });
  await waitFor(() => p.dom.window.document.getElementById('name').value === 'Миша');
  const doc = p.dom.window.document;
  expect(doc.getElementById('name-step').hidden).toBe(false);
  expect(doc.getElementById('host-step').hidden).toBe(true);
  expect(doc.getElementById('host').value).toBe('');
  expect(doc.getElementById('pair').disabled).toBe(true);
});

test('имя из нативного приложения тоже требует подтверждения', async () => {
  const plugin = { pendingName: async () => ({ name: 'Михаил' }), connect: async () => {}, clearPendingName: async () => {} };
  const p = page({ capacitor: { isNativePlatform: () => true, Plugins: { Host: plugin } } });
  await waitFor(() => p.dom.window.document.getElementById('name').value === 'Михаил');
  const doc = p.dom.window.document;
  expect(doc.getElementById('name-step').hidden).toBe(false);
  expect(doc.getElementById('host-step').hidden).toBe(true);
});

test('Hosted в локальном Android вызывает HostPlugin с каноническим Gateway origin', async () => {
  let connected;
  const plugin = { pendingName: async () => ({}), connect: async value => { connected = value; } };
  const p = page({ capacitor: { isNativePlatform: () => true, Plugins: { Host: plugin } } });
  const doc = p.dom.window.document;
  doc.getElementById('name').value = 'Миша'; submit(p.dom, doc.getElementById('name-form'));
  await waitFor(() => doc.getElementById('test-status').dataset.kind === 'success');
  doc.getElementById('edition').value = 'hosted'; doc.getElementById('edition').dispatchEvent(new p.dom.window.Event('change'));
  expect(doc.getElementById('hosted-code-field').hidden).toBe(true);
  expect(doc.getElementById('hosted-code').disabled).toBe(true);
  expect(doc.getElementById('hosted-code').required).toBe(false);
  expect(doc.getElementById('hosted-claim').textContent).toBe('Продолжить');
  const form = doc.getElementById('hosted-panel');
  expect(form.checkValidity()).toBe(true);
  form.requestSubmit();
  await waitFor(() => connected);
  expect(connected).toEqual({ url: 'https://app.scrtrbot.ru', name: 'Миша' });
  expect(p.calls.some(([url]) => url.includes('/hosted/'))).toBe(false);
});

test.each(['expired', 'failed'])('Gateway %s probe показывает ошибку в Hosted форме', async state => {
  const p = page({ url: 'https://app.scrtrbot.ru/', respond: async url => String(url) === '/hosted/status'
    ? Response.json({ state })
    : Response.json({ app: 'secretary' }) });
  const doc = p.dom.window.document;
  doc.getElementById('name').value = 'Миша'; submit(p.dom, doc.getElementById('name-form'));
  await waitFor(() => doc.getElementById('hosted-error').textContent.length > 0);
  expect(doc.getElementById('edition').value).toBe('hosted');
  expect(doc.getElementById('hosted-panel').hidden).toBe(false);
  expect(doc.getElementById('hosted-error').textContent).toContain(state === 'expired' ? 'истёк' : 'Не удалось создать Hosted');
});

test('Gateway marker выбирает Hosted, same-origin без marker сохраняет Developer', async () => {
  const p = page({ url: 'https://app.scrtrbot.ru/', respond: async url => String(url) === '/hosted/status'
    ? new Response(JSON.stringify({ state: 'unauthenticated' }), { status: 401, headers: { 'Content-Type': 'application/json' } })
    : Response.json({ app: 'secretary' }) });
  const doc = p.dom.window.document;
  doc.getElementById('name').value = 'Миша'; submit(p.dom, doc.getElementById('name-form'));
  await waitFor(() => p.calls.some(([url]) => url === '/hosted/status'));
  await waitFor(() => doc.getElementById('edition').value === 'hosted');
  expect(doc.getElementById('edition').value).toBe('hosted');
  expect(doc.getElementById('hosted-panel').hidden).toBe(false);
  expect(doc.getElementById('host-form').hidden).toBe(true);

  const unmarked = page({ url: 'https://app.scrtrbot.ru/', respond: async url => String(url) === '/hosted/status'
    ? Response.json({ error: 'not found' }, { status: 404 })
    : Response.json({ app: 'secretary' }) });
  const other = unmarked.dom.window.document;
  other.getElementById('name').value = 'Миша'; submit(unmarked.dom, other.getElementById('name-form'));
  await waitFor(() => unmarked.calls.some(([url]) => url === '/hosted/status'));
  await waitFor(() => unmarked.calls.length > 1);
  expect(other.getElementById('edition').value).toBe('developer');
  other.getElementById('edition').value = 'developer';
  other.getElementById('edition').dispatchEvent(new unmarked.dom.window.Event('change'));
  expect(other.getElementById('host-form').hidden).toBe(false);
  expect(other.getElementById('hosted-panel').hidden).toBe(true);
});

test('без имени шаг не пропускается, пустое имя не пускает дальше', () => {
  const p = page();
  const doc = p.dom.window.document;
  submit(p.dom, doc.getElementById('name-form'));
  expect(doc.getElementById('name-step').hidden).toBe(false);
  expect(doc.getElementById('name-error').textContent).toBe('Введите имя');
  doc.getElementById('name').value = 'Миша';
  submit(p.dom, doc.getElementById('name-form'));
  expect(doc.getElementById('name-step').hidden).toBe(true);
  expect(doc.getElementById('host-step').hidden).toBe(false);
  expect(doc.getElementById('owner-label').textContent).toBe('Миша');
});

test('неудачная проверка Host держит код и подключение недоступными', async () => {
  const p = page();
  const doc = p.dom.window.document;
  p.respond(async () => { throw new TypeError('network'); });
  doc.getElementById('name').value = 'Миша';
  submit(p.dom, doc.getElementById('name-form'));
  // Адрес уже подставлен, проверка запускается сама и падает.
  await waitFor(() => doc.getElementById('test-status').dataset.kind === 'error');
  expect(doc.getElementById('test-status').textContent).toContain('не отвечает');
  expect(doc.getElementById('pair').disabled).toBe(true);
  expect(doc.getElementById('code').disabled).toBe(true);
  expect(doc.getElementById('code-field').hidden).toBe(true);
  // Повторная проверка кнопкой тоже не открывает подключение.
  doc.getElementById('test').click();
  await waitFor(() => doc.getElementById('test-status').textContent.includes('не отвечает') && !doc.getElementById('test').disabled);
  expect(doc.getElementById('pair').disabled).toBe(true);
});

test('успешная проверка открывает код, неверный код показывает ошибку', async () => {
  const p = page();
  const doc = p.dom.window.document;
  doc.getElementById('name').value = 'Миша';
  submit(p.dom, doc.getElementById('name-form'));
  // Имя подтвердили — тест Host уже запущен автоматически на адресе текущего Host.
  await waitFor(() => doc.getElementById('test-status').dataset.kind === 'success');
  expect(doc.getElementById('pair').disabled).toBe(false);
  expect(doc.getElementById('code').disabled).toBe(false);
  expect(doc.getElementById('code-field').hidden).toBe(false);
  expect(doc.getElementById('pair').textContent).toBe('Подключить');

  p.respond(async request => String(request).endsWith('/pair')
    ? new Response('Неверный или просроченный код.', { status: 401 })
    : Response.json({ app: 'secretary' }));
  doc.getElementById('code').value = 'WRONG-COD';
  doc.getElementById('pair').click();
  await waitFor(() => doc.getElementById('pair-error').textContent.includes('Неверный или просроченный код'));
  expect(doc.getElementById('pair').disabled).toBe(false);
});

test('запоздавшая проверка не разрешает подключение к старому адресу', async () => {
  const p = page();
  const doc = p.dom.window.document;
  let resolveOld;
  p.respond(() => new Promise(resolve => { resolveOld = resolve; }));
  doc.getElementById('name').value = 'Миша';
  submit(p.dom, doc.getElementById('name-form'));
  const host = doc.getElementById('host');
  host.value = 'https://other.test';
  host.dispatchEvent(new p.dom.window.Event('input'));
  resolveOld(Response.json({app:'secretary'}));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(doc.getElementById('pair').disabled).toBe(true);
  expect(doc.getElementById('test-status').dataset.kind).toBe('');
  p.respond(async () => Response.json({app:'secretary'}));
  doc.getElementById('test').click();
  await waitFor(() => doc.getElementById('test-status').dataset.kind === 'success');
  expect(doc.getElementById('pair').textContent).toBe('Продолжить');
});
