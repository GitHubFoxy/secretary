import { readFileSync } from 'node:fs';

// Only an operator-installed, reviewed Movie Picker build may run on the Host
// origin. Never resolve this from an agent publication or a requested path.
function installedFile(path: string | undefined) {
  if (!path) return;
  try { return readFileSync(path); }
  catch { console.warn('Movie Picker: настроенный файл недоступен'); }
}

const shell = installedFile(process.env.SECRETARY_MOVIE_PICKER_HTML);
const port = Number(process.env.SECRETARY_MOVIE_PICKER_PORT ?? 3789);
const token = installedFile(process.env.SECRETARY_MOVIE_PICKER_KEY_FILE)?.toString().trim();
const privateHeaders = { 'Cache-Control': 'private, no-store', 'Content-Type': 'application/json' };

export function moviePickerShell() {
  if (!shell) return new Response('Not found', { status: 404 });
  return new Response(shell, { headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  } });
}

// The Effect service accepts read, rate and import through one JSON endpoint.
// In particular, its standalone /login endpoint is never proxied.
export async function moviePickerApi(request: Request) {
  const fail = (status: number) => Response.json({ error: 'Movie Picker unavailable' }, { status, headers: privateHeaders });
  if (!shell) return fail(404);
  if (request.method !== 'POST') return fail(405);
  const site = request.headers.get('sec-fetch-site');
  if (request.headers.get('x-picker') !== '1' || !request.headers.has('origin') || (site && site !== 'same-origin')) return fail(403);
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') return fail(415);
  if (Number(request.headers.get('content-length') ?? Infinity) > 65_536) return fail(413);
  if (!token || !/^[a-f0-9]{64}$/.test(token) || !Number.isInteger(port) || port < 1 || port > 65535) return fail(503);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/history`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: await request.arrayBuffer(),
    });
    if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'application/json') {
      await response.body?.cancel();
      return fail(response.status >= 400 && response.status < 500 ? response.status : 502);
    }
    return new Response(response.body, { status: response.status, headers: privateHeaders });
  } catch { return fail(502); }
}
