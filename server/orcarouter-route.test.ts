import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAuth } from './auth';

test('GET /orcarouter/limits отвечает нормализованным состоянием без ключа', async () => {
  const home = mkdtempSync(join(tmpdir(), 'secretary-orca-route-'));
  const proc = Bun.spawn([process.execPath, 'index.ts'], {
    cwd: import.meta.dir,
    env: { ...process.env, HOME: home, SECRETARY_PORT: '0', SECRETARY_MCP_PORT: '0', SECRETARY_PREVIEW_PORT: '0' },
    stdout: 'pipe', stderr: 'pipe',
  });
  try {
    const { value } = await proc.stdout.getReader().read();
    const url = new TextDecoder().decode(value).match(/http:\/\/[^\s]+/)?.[0];
    expect(url).toBeDefined();
    const auth = openAuth(join(home, '.secretary'));
    const token = auth.pair(auth.createCode(), 'test');
    const response = await fetch(new URL('/orcarouter/limits', url), { headers: { cookie: `secretary=${token}` } });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({
      provider: 'orcarouter', state: 'unavailable', currency: 'USD',
      message: 'Ключ OrcaRouter не настроен на Host',
    });
  } finally {
    proc.kill();
    await proc.exited;
    rmSync(home, { recursive: true, force: true });
  }
});
