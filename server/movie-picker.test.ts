import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAuth } from './auth';

test('Movie Picker отдаёт оболочку всем, данные и изменения доступны только владельцу Host', async () => {
  const home = mkdtempSync(join(tmpdir(), 'movie-picker-host-'));
  const html = join(home, 'index.html');
  const key = join(home, 'token');
  writeFileSync(html, '<h1>Movie Picker</h1>');
  writeFileSync(key, 'a'.repeat(64), { mode: 0o600 });
  const calls: { method: string; url: string; headers: Headers }[] = [];
  const api = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    calls.push({ method: request.method, url: request.url, headers: new Headers(request.headers) });
    if (calls.length === 3) return Response.redirect('http://127.0.0.1:1/');
    return Response.json({ history: ['demo'], input: await request.text() }, { headers: { 'Set-Cookie': 'leak=1', 'Access-Control-Allow-Origin': '*' } });
  } });
  const proc = Bun.spawn([process.execPath, 'index.ts'], { cwd: import.meta.dir, env: {
    ...process.env, HOME: home, SECRETARY_PORT: '0', SECRETARY_MCP_PORT: '0', SECRETARY_PREVIEW_PORT: '0',
    SECRETARY_MOVIE_PICKER_HTML: html, SECRETARY_MOVIE_PICKER_PORT: String(api.port), SECRETARY_MOVIE_PICKER_KEY_FILE: key,
  }, stdout: 'pipe', stderr: 'pipe' });
  try {
    const { value } = await proc.stdout.getReader().read();
    const host = new URL(new TextDecoder().decode(value).match(/http:\/\/[^\s]+/)![0]);
    const shell = new URL('/movie-picker/', host);
    const endpoint = new URL('api/history', shell);
    const read = { method: 'POST', body: '{"action":"read"}' };
    const write = { method: 'POST', body: '{"action":"rate","id":"demo","score":8}' };
    const page = await fetch(shell);
    expect(page.status).toBe(200);
    expect(await page.text()).toBe('<h1>Movie Picker</h1>');
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect((await fetch(endpoint, read)).status).toBe(401);
    expect((await fetch(endpoint, write)).status).toBe(401);
    const auth = openAuth(join(home, '.secretary'));
    const cookie = 'secretary=' + auth.pair(auth.createCode(), 'fixture');
    const headers = { cookie, origin: host.origin, 'Content-Type': 'application/json', 'X-Picker': '1', Authorization: 'Bearer forged' };
    expect((await fetch(endpoint, { ...write, headers: { ...headers, origin: 'https://preview.example.org' } })).status).toBe(403);
    expect((await fetch(endpoint, { ...write, headers: { ...headers, 'sec-fetch-site': 'same-site' } })).status).toBe(403);
    expect((await fetch(endpoint, { ...write, headers: { cookie } })).status).toBe(403);
    expect((await fetch(endpoint, { ...write, headers: { ...headers, 'X-Picker': '' } })).status).toBe(403);
    expect((await fetch(endpoint, { ...write, headers: { ...headers, 'Content-Type': 'text/plain' } })).status).toBe(415);
    expect((await fetch(endpoint, { method: 'POST', headers, body: 'x'.repeat(65537) })).status).toBe(413);
    expect((await fetch(endpoint, { headers })).status).toBe(405);
    expect((await fetch(new URL('login', shell), { ...write, headers })).status).toBe(404);
    expect(calls).toHaveLength(0);
    const response = await fetch(endpoint, { ...read, headers });
    expect(response.status).toBe(200);
    expect((await response.json()).history).toEqual(['demo']);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.has('set-cookie')).toBe(false);
    expect(response.headers.has('access-control-allow-origin')).toBe(false);
    expect(calls[0].headers.get('authorization')).toBe('Bearer ' + 'a'.repeat(64));
    expect(calls[0].headers.has('cookie')).toBe(false);
    const result = await fetch(endpoint, { ...write, headers });
    expect((await result.json()).input).toBe(write.body);
    expect(calls[1].method).toBe('POST');
    expect(new URL(calls[1].url).pathname).toBe('/api/history');
    expect((await fetch(endpoint, { ...read, headers })).status).toBe(502);
    expect(calls).toHaveLength(3);
  } finally {
    proc.kill(); await proc.exited; api.stop(true); rmSync(home, { recursive: true, force: true });
  }
});
