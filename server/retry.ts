export const lifetime = 24 * 3600_000;

export function retryAfter(value: unknown, now = Date.now()) {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) return Math.min(Number.MAX_SAFE_INTEGER, now + Number(raw) * 1000);
  if (!/^[A-Za-z]{3}, \d\d [A-Za-z]{3} \d{4} \d\d:\d\d:\d\d GMT$/.test(raw)) return;
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.max(now, at);
}

function classify(status: number, message: string, code: unknown) {
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'billing';
  if (status === 429) return 'rate';
  if ([408,502,503,504].includes(status)) return 'temporary';
  if (status >= 400 || /^CLI_MISSING/.test(message)) return 'permanent';
  if (/\b(EAGAIN|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EMFILE|ENFILE)\b/.test([code,message].join(' ')))
    return 'temporary';
  return 'unknown';
}

export function launchFailure(error: unknown) {
  const err = error as any;
  const data = err?.cause?.data ?? err?.data ?? err?.cause ?? err;
  const headers = data?.headers ?? data?.responseHeaders;
  const header = headers instanceof Headers ? headers.get('retry-after') :
    Object.entries(headers ?? {}).find(([name])=>name.toLowerCase()==='retry-after')?.[1];
  const retryAt = retryAfter(header ?? data?.retryAfter);
  const status = Number(data?.httpStatusCode ?? data?.statusCode ?? data?.status);
  const message = err instanceof Error ? err.message : String(error ?? '');
  const kind = data?.quota === true ? 'quota' : data?.blocked === true ? 'blocked' :
    classify(status,message,data?.code ?? err?.code);
  return { kind, retryAt, transient: kind === 'temporary' || kind === 'rate' };
}
