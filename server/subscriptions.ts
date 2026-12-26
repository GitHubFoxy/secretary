import { createHash } from 'node:crypto';
import { codexSubscription } from './codex';
import { goKey, opencodeLimits } from './opencode-limits';
import { modelDetails } from './models';
import { hostDenial } from './model-policy';
import { opencodeWindows } from '../web/src/opencode-limits.js';

export type Model = { harness: string; model: string; reasoning: string | null };
export type Route = Model & {
  id: string; subscription: string; account: string; limitId: string; maxDebit: number;
};
export type Quota = { left: number; retryAt?: number; checkAt?: number };
export type Subscriptions = {
  routes: Route[];
  quota: (route: Route) => Promise<Quota>;
  catalog: typeof modelDetails;
};

function fingerprint(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export function quotaWindows(windows: { used: number; limited?: boolean; reset?: number }[], now = Date.now()): Quota {
  if (!windows.length || windows.some(w => !Number.isFinite(w.used) || w.used < 0 || w.used > 100))
    throw Error('Нет достоверного остатка');
  const blocked = windows.filter(w => w.limited || w.used >= 100);
  if (!blocked.length) return { left: Math.min(...windows.map(w => 100 - w.used)) };
  const resets = blocked.map(w => w.reset).filter((t): t is number => !!t && Number.isFinite(t) && t > now);
  return { left: 0, retryAt: resets.length === blocked.length ? Math.max(...resets) : undefined,
    checkAt: resets.length ? Math.min(...resets) : undefined };
}

export function codexQuota(data: any, id: string) {
  const groups = data?.rateLimitsByLimitId;
  const snapshot = groups && Object.keys(groups).length ? groups[id] : data?.rateLimits;
  if (!snapshot || snapshot.limitId !== id || snapshot.credits?.hasCredits !== false || snapshot.credits?.unlimited !== false ||
      !snapshot.primary || !snapshot.secondary)
    throw Error('Группа подписки Codex не подтверждена');
  const windows = [snapshot.primary,snapshot.secondary];
  if (windows.some(w => !Number.isSafeInteger(w.windowDurationMins) || w.windowDurationMins <= 0 ||
      !Number.isSafeInteger(w.resetsAt) || w.resetsAt * 1000 <= Date.now()) ||
      snapshot.primary.windowDurationMins === snapshot.secondary.windowDurationMins)
    throw Error('Окна подписки Codex не подтверждены');
  const quota = quotaWindows(windows.map(w => ({
    used: w.usedPercent, reset: w.resetsAt * 1000,
  })));
  if (snapshot.rateLimitReachedType && quota.left > 0) throw Error('Противоречивые данные Codex');
  return quota;
}

async function quota(route: Route) {
  if (route.harness === 'codex') return codexQuota(await codexSubscription(route.account), route.limitId);
  const key = await goKey(route.account);
  return goQuota((await opencodeLimits(key)).windows);
}

export function goQuota(windows:import('./opencode-limits').OpencodeWindow[], now = Date.now()) {
  if (windows.length !== 3 || !['rolling','weekly','monthly'].every(id =>
      windows.some(w => w.id === id && typeof w.limited === 'boolean')))
    throw Error('Окна подписки Go не подтверждены');
  const effective = opencodeWindows(windows, now);
  const result = quotaWindows(windows.map(w => ({ used: w.percent, limited: w.limited, reset: Date.parse(w.resetsAt ?? '') })), now);
  if (effective.some(w => w.waitingForRefresh)) result.retryAt = undefined;
  if (effective.some(w => (w.effectivePercent ?? w.percent) >= 100)) result.left = 0;
  return result;
}

// Only the Host can attest that overages are disabled and an exclusive subscription
// has an enforced per-turn ceiling (percentage points in every applicable window).
export function subscriptions(enabled: string[], raw = process.env.SECRETARY_SUBSCRIPTION_ROUTES): Subscriptions {
  const routes: Route[] = [];
  if (raw) {
    const entries = JSON.parse(raw);
    if (!Array.isArray(entries)) throw Error('Неверные маршруты подписок');
    for (const r of entries) {
      if (!r || r.subscriptionOnly !== true || r.exclusive !== true ||
          !Number.isFinite(r.maxDebit) || r.maxDebit <= 0 || r.maxDebit > 100 ||
          typeof r.model !== 'string' || !r.model || r.model === 'default' ||
          typeof r.reasoning !== 'string' || !r.reasoning || !/^[a-f0-9]{64}$/.test(r.account) ||
          !(r.harness === 'codex' && typeof r.limitId === 'string' && r.limitId ||
            r.harness === 'opencode' && /^opencode-go\/[\w.-]+$/.test(r.model) && r.limitId === 'go'))
        throw Error('Неподтверждённый маршрут подписки');
      if (hostDenial(enabled, r)) continue;
      if (routes.some(x => matches(x,r))) throw Error('Неоднозначный маршрут подписки');
      const {harness,model,reasoning,account,limitId,maxDebit} = r;
      const id = fingerprint(JSON.stringify([harness,model,reasoning,account,limitId,maxDebit]));
      routes.push({ id,harness,model,reasoning,account,limitId,maxDebit,subscription:harness === 'codex' ? 'Codex' : 'OpenCode Go' });
    }
  }
  return { routes, quota, catalog:modelDetails };
}

export function matches(a: Model, b: Model) {
  return a.harness === b.harness && a.model === b.model && a.reasoning === b.reasoning;
}
