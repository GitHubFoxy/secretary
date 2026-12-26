import { createHash } from 'node:crypto';
import { homedir } from 'node:os';

// Лимиты OpenCode Go: провайдер отдаёт их отдельным API (см. https://opencode.ai/docs/console/go#usage),
// в ответах inference их нет. Тот же ключ, которым PAG ходит в Go upstream.
const keyFile = `${homedir()}/pag/cpa/secrets/opencode-go.key`;

export type OpencodeWindow = { id: 'rolling' | 'weekly' | 'monthly'; percent: number; resetsAt?: string; limited: boolean };
export type OpencodeLimits = { windows: OpencodeWindow[] };

export function parseOpencodeLimits(data: any): OpencodeLimits {
  const usage = data?.usage;
  if (!usage || typeof usage !== 'object') throw new Error('OpenCode не вернул лимиты');
  const windows: OpencodeWindow[] = [];
  for (const id of ['rolling', 'weekly', 'monthly'] as const) {
    const meter = usage[id];
    if (!meter || !['ok','rate-limited'].includes(meter.status) || !Number.isFinite(meter.percent) || meter.percent < 0 || meter.percent > 100) throw new Error('OpenCode вернул лимиты без окна ' + id);
    windows.push({ id, percent: meter.percent, ...(typeof meter.resetsAt === 'string' ? { resetsAt: meter.resetsAt } : {}), limited: meter.status === 'rate-limited' });
  }
  return { windows };
}

export async function goKey(expected?: string) {
  const key = await Bun.file(keyFile).text().catch(() => '');
  if (!key.trim()) throw new Error('Нет ключа OpenCode Go на Host');
  if (expected && createHash('sha256').update(key.trim()).digest('hex') !== expected) throw Error('Изменилась подписка Go');
  return key.trim();
}

export async function opencodeLimits(pinned?: string): Promise<OpencodeLimits> {
  const key = pinned ?? await goKey();
  const response = await fetch('https://opencode.ai/inference/go/v1/usage', {
    headers: { Authorization: `Bearer ${key.trim()}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`OpenCode вернул HTTP ${response.status}`, {
    cause: {status:response.status, retryAfter:response.headers.get('retry-after')},
  });
  return parseOpencodeLimits(await response.json());
}
