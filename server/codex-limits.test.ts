import { expect, test } from 'bun:test';
import { accessSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAuth } from './auth';

test('ручной сброс Codex требует входа и ключа попытки, повтор возвращает прежний результат', async () => {
  const fake = join(import.meta.dir, 'test-fixtures', 'fake-codex.ts');
  accessSync(fake);
  const home = mkdtempSync(join(tmpdir(), 'secretary-codex-limits-'));
  const launcher = join(home, 'codex');
  const pidFile = join(home, 'app-server.pid');
  writeFileSync(launcher, `#!/bin/sh\nprintf '%s' "$$" > "${pidFile}"\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o700 });
  const proc = Bun.spawn([process.execPath, 'index.ts'], {
    cwd: import.meta.dir,
    env: { HOME: home, CODEX_HOME: home, PATH: home, SECRETARY_PORT: '0', SECRETARY_MCP_PORT: '0', SECRETARY_PREVIEW_PORT: '0' },
    stdout: 'pipe',
    stderr: 'inherit',
  });
  try {
    const { value } = await proc.stdout.getReader().read();
    const url = new TextDecoder().decode(value).match(/http:\/\/[^\s]+/)![0];
    const auth = openAuth(join(home, '.secretary'));
    const token = auth.pair(auth.createCode(), 'test');
    const headers = { cookie: `secretary=${token}` };
    const limits = () => fetch(new URL('/codex/limits', url), { headers }).then(response => response.json());
    const endpoint = new URL('/codex/limits/reset', url);
    const key = { 'Idempotency-Key': crypto.randomUUID() };
    expect((await fetch(endpoint, { method: 'POST', headers: key })).status).toBe(401);
    expect((await fetch(endpoint, { headers: { ...headers, ...key } })).status).toBe(405);
    expect((await fetch(endpoint, { method: 'POST', headers })).status).toBe(400);
    expect((await fetch(endpoint, { method: 'POST', headers: { ...headers, ...key, origin: 'https://other.example' } })).status).toBe(403);
    expect(await limits()).toMatchObject({
      rateLimitResetCredits: { availableCount: 1 },
      rateLimits: { primary: { resetsAt: 1800000000 } },
    });
    const reset = () => fetch(endpoint, { method: 'POST', headers: { ...headers, ...key, origin: new URL(url).origin } });
    writeFileSync(join(home, 'drop-reset-response'), '');
    expect((await reset()).status).toBe(502);
    expect(await (await reset()).json()).toEqual({ outcome: 'alreadyRedeemed' });
    expect(await limits()).toMatchObject({ rateLimitResetCredits: { availableCount: 0 }, rateLimits: { primary: { usedPercent: 0 } } });
    expect(() => process.kill(Number(readFileSync(pidFile, 'utf8')), 0)).toThrow();
    rmSync(launcher);
    expect((await reset()).status).toBe(502);
  } finally {
    proc.kill();
    await proc.exited;
    rmSync(home, { recursive: true, force: true });
  }
});
