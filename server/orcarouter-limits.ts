import { Secrets } from './secrets';

// Официальный API OrcaRouter: GET /v1/tools/balance отдаёт wallet_usd и spendable_usd.
// https://docs.orcarouter.ai/agent-infra/tools/pricing-and-billing
// Ключ живёт только на Host в зашифрованном secrets.json и в браузер не попадает.
const officialUrl = 'https://api.orcarouter.ai';

export type OrcarouterLimits = {
  provider: 'orcarouter';
  state: 'ok' | 'error' | 'unavailable';
  currency: 'USD';
  updatedAt: string;
  message?: string;
  available?: number;
  wallet?: number;
  expiresAt?: string;
};

type Dependencies = {
  getKey?: () => Promise<string | undefined>;
  fetch?: typeof fetch;
  now?: () => Date;
};

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isNonNegative = (value: unknown): value is number => isNumber(value) && value >= 0;

export function parseOrcarouterBalance(body: any, subscription?: any, now = new Date()): OrcarouterLimits {
  const data = body?.data;
  if (body?.success !== true || !data || typeof data !== 'object') throw new Error('OrcaRouter не вернул баланс');
  if (!isNonNegative(data.spendable_usd) || !isNumber(data.wallet_usd)) throw new Error('OrcaRouter вернул баланс без сумм');
  const accessUntil = Number(subscription?.access_until);
  const expiresAt = Number.isFinite(accessUntil) && accessUntil > 0 ? new Date(accessUntil * 1000).toISOString() : undefined;
  return {
    provider: 'orcarouter',
    state: 'ok',
    currency: 'USD',
    available: data.spendable_usd,
    wallet: data.wallet_usd,
    ...(expiresAt ? { expiresAt } : {}),
    updatedAt: now.toISOString(),
  };
}

function failed(state: 'error' | 'unavailable', message: string, now: Date): OrcarouterLimits {
  return { provider: 'orcarouter', state, currency: 'USD', updatedAt: now.toISOString(), message };
}

function reasonText(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  if (/abort|timeout|timed out/i.test(text)) return 'OrcaRouter не ответил вовремя';
  if (/HTTP 401|HTTP 403/.test(text)) return 'OrcaRouter отклонил ключ. Проверьте его в консоли';
  if (/HTTP 429/.test(text)) return 'OrcaRouter временно ограничил частоту запросов';
  if (/HTTP 503/.test(text)) return 'OrcaRouter временно не отдаёт баланс';
  const status = text.match(/HTTP (\d{3})/)?.[1];
  if (status) return `OrcaRouter ответил ошибкой HTTP ${status}`;
  if (/не вернул баланс|без сумм/.test(text)) return text;
  return 'Не удалось получить баланс OrcaRouter';
}

async function readJson(request: typeof fetch, url: string, key: string) {
  const response = await request(url, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`OrcaRouter вернул HTTP ${response.status}`);
  return response.json();
}

export async function orcarouterLimits(dependencies: Dependencies = {}): Promise<OrcarouterLimits> {
  const getKey = dependencies.getKey ?? (() => new Secrets().get('ORCAROUTER_API_KEY'));
  const request = dependencies.fetch ?? fetch;
  const now = dependencies.now ?? (() => new Date());

  let key: string | undefined;
  try {
    key = (await getKey())?.trim();
  } catch {
    return failed('error', 'Не удалось прочитать ключ OrcaRouter на Host', now());
  }
  if (!key) return failed('unavailable', 'Ключ OrcaRouter не настроен на Host', now());

  const [balance, subscription] = await Promise.allSettled([
    readJson(request, `${officialUrl}/v1/tools/balance`, key),
    readJson(request, `${officialUrl}/v1/dashboard/billing/subscription`, key),
  ]);
  if (balance.status === 'rejected') return failed('error', reasonText(balance.reason), now());
  try {
    return parseOrcarouterBalance(balance.value, subscription.status === 'fulfilled' ? subscription.value : undefined, now());
  } catch (error) {
    return failed('error', reasonText(error), now());
  }
}
