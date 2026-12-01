import { expect, test } from 'bun:test';
import { normalizeHost, pairingEnabled, pairDevice, saveOwnerName, testHost } from '../public/onboarding.js';

test('код сопряжения доступен только после успешной проверки Host', () => {
  expect(pairingEnabled('idle')).toBe(false);
  expect(pairingEnabled('testing')).toBe(false);
  expect(pairingEnabled('error')).toBe(false);
  expect(pairingEnabled('success')).toBe(true);
});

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

test('имя Owner сохраняется только после подключения', async () => {
  const seen = [];
  await saveOwnerName('Миша', async (url, options) => { seen.push([url, options]); return Response.json({name:'Миша'}); });
  expect(seen[0][0]).toBe('/settings/owner');
  expect(seen[0][1].method).toBe('PUT');
  expect(JSON.parse(seen[0][1].body)).toEqual({name:'Миша'});
  await expect(saveOwnerName('  ', async () => { throw new Error('не должен вызываться'); })).resolves.toBeUndefined();
});
