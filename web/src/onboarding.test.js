import { expect, test } from 'bun:test';
import { claimHosted, hostedStatus, normalizeHost, pairDevice, saveOwnerName, testHost, waitForHosted } from '../public/onboarding.js';

test('проверка Host показывает ошибку при недоступном Host и успех у Secretary', async () => {
  await expect(testHost('https://host.test', async () => { throw new TypeError('network'); })).rejects.toThrow('не отвечает');
  await expect(testHost('https://host.test', async () => new Response('bad', {status:503}))).rejects.toThrow('503');
  await expect(testHost('https://host.test', async () => Response.json({app:'other'}))).rejects.toThrow('не Host Secretary');

  let requested;
  await expect(testHost('https://host.test/', async url => { requested = url; return Response.json({app:'secretary'}); })).resolves.toBe('https://host.test');
  expect(requested).toBe('https://host.test/health');
});

test('Host validation не пропускает небезопасный адрес и путь', () => {
  expect(() => normalizeHost('http://host.test')).toThrow('HTTPS');
  expect(() => normalizeHost('https://host.test/app')).toThrow('без пути');
  expect(normalizeHost('http://localhost:3000')).toBe('http://localhost:3000');
  expect(normalizeHost('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
});

test('неверный код даёт понятную ошибку, успешный — не возвращает ошибку', async () => {
  const seen = [];
  const bad = async (url, options) => { seen.push([url, options]); return new Response('Неверный или просроченный код.', {status:401}); };
  await expect(pairDevice('AAAA-BBBB', bad)).rejects.toThrow('Неверный или просроченный код');
  expect(seen[0][0]).toBe('/pair');
  expect(seen[0][1].headers.Accept).toBe('application/json');
  await expect(pairDevice('AAAA-BBBB', async () => Response.json({ok:true}))).resolves.toBeUndefined();
});

test('запрос сохранения имени Owner содержит имя и не отправляется для пустого имени', async () => {
  const seen = [];
  await saveOwnerName('Миша', async (url, options) => { seen.push([url, options]); return Response.json({name:'Миша'}); });
  expect(seen[0][0]).toBe('/settings/owner');
  expect(seen[0][1].method).toBe('PUT');
  expect(JSON.parse(seen[0][1].body)).toEqual({name:'Миша'});
  await expect(saveOwnerName('  ', async () => { throw new Error('не должен вызываться'); })).resolves.toBeUndefined();
});

test('проверка Host ограничена по времени и не следует перенаправлениям', async () => {
  const original = AbortSignal.timeout;
  AbortSignal.timeout = () => original(10);
  try {
    await expect(testHost('https://host.test', (url, options) => {
      expect(options.redirect).toBe('error');
      return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
    })).rejects.toThrow('не ответил вовремя');
  } finally {
    AbortSignal.timeout = original;
  }
});

test('Hosted claim принимает provisioning и ready, отклоняет неверный контракт и HTTP ошибки', async () => {
  const states = [];
  await claimHosted('CODE', async (url, options) => {
    expect(url).toBe('/hosted/claim');
    expect(JSON.parse(options.body)).toEqual({ code: 'CODE' });
    return Response.json({ state: 'provisioning' });
  }, state => states.push(state));
  expect(states).toEqual(['provisioning']);
  await expect(claimHosted('CODE', async () => Response.json({ state: 'ready' }), state => states.push(state))).resolves.toBeUndefined();
  expect(states.at(-1)).toBe('ready');
  await expect(claimHosted('CODE', async () => Response.json({ state: 'unknown' }))).rejects.toThrow('неверный статус');
  await expect(claimHosted('CODE', async () => new Response('', { status: 401 }))).rejects.toThrow('Неверный или просроченный');
});

test('Hosted после claim берет итоговый provisioning → ready только из GET status', async () => {
  const calls = [];
  let poll = 0;
  await claimHosted('CODE', async (url, options) => {
    calls.push(url);
    return Response.json({ state: 'ready' });
  });
  const states = [];
  const final = await waitForHosted(async url => { calls.push(url); return Response.json({ state: ++poll === 1 ? 'provisioning' : 'ready' }); }, state => states.push(state));
  expect(final).toBe('ready');
  expect(states).toEqual(['provisioning', 'ready']);
  expect(calls).toEqual(['/hosted/claim', '/hosted/status', '/hosted/status']);
});

test('Hosted status принимает provisioning, ready, expired и отклоняет неверный ответ', async () => {
  for (const state of ['provisioning', 'ready', 'expired'])
    await expect(hostedStatus(async url => { expect(url).toBe('/hosted/status'); return Response.json({ state }); })).resolves.toBe(state);
  await expect(hostedStatus(async () => Response.json({ state: 'unauthenticated' }, { status: 401 }))).resolves.toBe('unauthenticated');
  await expect(hostedStatus(async () => Response.json({ error: 'unauthorized' }, { status: 401 }))).rejects.toThrow('проверить создание Hosted');
  await expect(hostedStatus(async () => Response.json({ state: 'invalid' }))).rejects.toThrow('неверный статус');
  await expect(hostedStatus(async () => new Response('', { status: 401 }))).rejects.toThrow('неверный ответ');
});
