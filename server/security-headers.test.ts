import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAuth } from './auth';
import { createApp } from './preview';
import { saveFile } from './files';

test('HTTP responses include security headers', async () => {
  const home = mkdtempSync(join(tmpdir(), 'secretary-headers-'));
  await Bun.write(join(home, 'public/setup.html'), 'setup');
  const proc = Bun.spawn([process.execPath, 'index.ts'], { cwd: import.meta.dir, env: { ...process.env, HOME: home, SECRETARY_WEB_DIR: home, SECRETARY_PREVIEW_URL: 'https://preview.example.com', SECRETARY_PORT: '0', SECRETARY_MCP_PORT: '0', SECRETARY_PREVIEW_PORT: '0' }, stdout: 'pipe', stderr: 'pipe' });
  try {
    const reader = proc.stdout.getReader();
    const { value } = await reader.read();
    const url = new TextDecoder().decode(value).match(/http:\/\/[^\s]+/)?.[0];
    expect(url).toBeDefined();
    const auth = openAuth(join(home, '.secretary'));
    const token = auth.pair(auth.createCode(), 'test');
    const html = join(home, 'index.html');
    await Bun.write(html, 'test');
    const app = await createApp('Тест', html, join(home, '.secretary'), 'https://preview.example.com');
    const cookie = `secretary=${token}`;
    const assetPath = '/assets/index-12345678.js';
    const body = 'console.log("fixture")';
    await Bun.write(join(home, 'dist', assetPath), body);
    const get = (encoding: string) => fetch(new URL(assetPath, url), {
      headers: {cookie, 'Accept-Encoding': encoding}, decompress:false
    });
    expect(await (await get('gzip')).text()).toBe(body);
    await Bun.write(join(home, 'dist', assetPath + '.gz'), Bun.gzipSync(body));
    const compressed = await get('br, gzip');
    expect(compressed.headers.get('content-encoding')).toBe('gzip');
    expect(compressed.headers.get('vary')).toContain('Accept-Encoding');
    expect(compressed.headers.get('content-type')).toContain('javascript');
    expect(compressed.headers.has('content-security-policy')).toBe(true);
    expect(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await compressed.arrayBuffer())))).toBe(body);
    for (const encoding of ['identity', 'gzip;q=0']) {
      const plain = await get(encoding);
      expect(plain.headers.has('content-encoding')).toBe(false);
      expect(await plain.text()).toBe(body);
    }
    expect((await fetch(new URL(assetPath, url))).status).toBe(401);
    const apps = new URL('/apps', url);
    expect((await fetch(apps)).status).toBe(401);
    expect(await (await fetch(apps, { headers: { cookie } })).json()).toEqual([app]);
    const pin = new URL('/apps/' + app.id + '/pin', url);
    expect((await fetch(pin, { method: 'POST', headers: { cookie, origin: 'https://preview.example.com' } })).status).toBe(403);
    expect(await (await fetch(pin, { method: 'POST', headers: { cookie, origin: apps.origin } })).json()).toEqual({ ...app, pinned: true, expires_at: null });
    const file = await saveFile(new Request('http://localhost/files?name=test.html', { method:'POST', body:'<script>1</script>' }), join(home, '.secretary'));
    const path = `files/${file.id}/${file.name}?preview`;
    expect((await fetch(new URL(path, url))).status).toBe(401);
    const preview = await fetch(new URL(path, url), { headers: { cookie:`secretary=${token}` } });
    expect(preview.status).toBe(200);
    expect(preview.headers.get('content-security-policy')).toContain("sandbox allow-scripts");
    expect(preview.headers.get('content-security-policy')).toContain("connect-src 'none'");
    expect(preview.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(preview.headers.get('x-content-type-options')).toBe('nosniff');
    for (const path of ['', 'private']) {
      const response = await fetch(new URL(path, url));
      expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    }
  } finally { proc.kill(); await proc.exited; rmSync(home, { recursive: true, force: true }); }
});
