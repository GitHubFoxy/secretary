import { expect, test } from 'bun:test';
import { orcarouterLimits, parseOrcarouterBalance } from './orcarouter-limits';

const now = new Date('2026-12-01T10:00:00.000Z');
const balance = { success: true, data: { spendable_usd: 12.4, wallet_usd: 18.75 } };

test('баланс OrcaRouter нормализуется в доступное и кошелёк', () => {
  expect(parseOrcarouterBalance(balance, undefined, now)).toEqual({
    provider: 'orcarouter', state: 'ok', currency: 'USD', available: 12.4, wallet: 18.75, updatedAt: now.toISOString(),
  });
});

test('срок действия ключа попадает в ответ, а нулевой access_until — нет', () => {
  expect(parseOrcarouterBalance(balance, { access_until: 1_800_000_000 }, now).expiresAt).toBe('2027-01-15T08:00:00.000Z');
  expect(parseOrcarouterBalance(balance, { access_until: 0 }, now).expiresAt).toBeUndefined();
});

test('ответ без сумм баланса отклоняется', () => {
  expect(() => parseOrcarouterBalance({ success: true, data: { wallet_usd: 1 } }, undefined, now)).toThrow('без сумм');
  expect(() => parseOrcarouterBalance({ success: true, data: { spendable_usd: -1, wallet_usd: 1 } }, undefined, now)).toThrow();
  expect(() => parseOrcarouterBalance({ success: false, data: {} }, undefined, now)).toThrow();
});

test('отрицательный wallet допустим при credit line, отрицательный spendable — нет', () => {
  expect(parseOrcarouterBalance({ success: true, data: { wallet_usd: -2.5, spendable_usd: 7.5 } }, undefined, now)).toMatchObject({
    state: 'ok', wallet: -2.5, available: 7.5,
  });
  expect(() => parseOrcarouterBalance({ success: true, data: { wallet_usd: 0, spendable_usd: -0.01 } }, undefined, now)).toThrow();
});

test('без ключа возвращается понятное состояние, а не ошибка запроса', async () => {
  let called = false;
  const result = await orcarouterLimits({
    getKey: async () => undefined,
    fetch: (async () => { called = true; throw new Error('не должен вызываться'); }) as typeof fetch,
    now: () => now,
  });
  expect(result).toMatchObject({ provider: 'orcarouter', state: 'unavailable', message: 'Ключ OrcaRouter не настроен на Host' });
  expect(called).toBe(false);
});

test('оба официальных запроса идут на api.orcarouter.ai с ключом на Host', async () => {
  const requests: { url: string; authorization: string | null }[] = [];
  const result = await orcarouterLimits({
    getKey: async () => 'sk-orca-test',
    now: () => now,
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), authorization: new Headers(init?.headers).get('authorization') });
      const body = String(url).endsWith('/v1/tools/balance')
        ? { success: true, data: { spendable_usd: 3.5, wallet_usd: 9 } }
        : { object: 'billing_subscription', access_until: 1_800_000_000 };
      return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch,
  });
  expect(requests.map(request => request.url).sort()).toEqual([
    'https://api.orcarouter.ai/v1/dashboard/billing/subscription',
    'https://api.orcarouter.ai/v1/tools/balance',
  ]);
  expect(requests.every(request => request.authorization === 'Bearer sk-orca-test')).toBe(true);
  expect(result).toMatchObject({ state: 'ok', available: 3.5, wallet: 9, expiresAt: '2027-01-15T08:00:00.000Z' });
  expect(JSON.stringify(result)).not.toContain('sk-orca-test');
});

test('недоступный balance API не ломает ответ и объясняет причину', async () => {
  const result = await orcarouterLimits({
    getKey: async () => 'sk-orca-test',
    now: () => now,
    fetch: (async (url: string | URL | Request) => String(url).endsWith('/v1/tools/balance')
      ? new Response('unavailable', { status: 503 })
      : new Response('{}', { status: 200 })) as typeof fetch,
  });
  expect(result).toEqual({
    provider: 'orcarouter', state: 'error', currency: 'USD', updatedAt: now.toISOString(),
    message: 'OrcaRouter временно не отдаёт баланс',
  });
});

test('сбой необязательного запроса срока не скрывает доступный баланс', async () => {
  const result = await orcarouterLimits({
    getKey: async () => 'sk-orca-test',
    now: () => now,
    fetch: (async (url: string | URL | Request) => String(url).endsWith('/v1/tools/balance')
      ? new Response(JSON.stringify(balance), { status: 200 })
      : new Response('nope', { status: 500 })) as typeof fetch,
  });
  expect(result).toMatchObject({ state: 'ok', available: 12.4, wallet: 18.75 });
  expect(result.expiresAt).toBeUndefined();
});

test('неизвестная ошибка запроса не попадает в ответ дословно', async () => {
  const result = await orcarouterLimits({
    getKey: async () => 'sk-orca-test',
    now: () => now,
    fetch: (async () => { throw new Error('socket hang up: internal detail'); }) as typeof fetch,
  });
  expect(result).toEqual({
    provider: 'orcarouter', state: 'error', currency: 'USD', updatedAt: now.toISOString(),
    message: 'Не удалось получить баланс OrcaRouter',
  });
});

test('неизвестный HTTP-статус показывается без сырого текста ответа', async () => {
  const result = await orcarouterLimits({
    getKey: async () => 'sk-orca-test',
    now: () => now,
    fetch: (async () => new Response('internal detail', { status: 500 })) as typeof fetch,
  });
  expect(result.message).toBe('OrcaRouter ответил ошибкой HTTP 500');
});
