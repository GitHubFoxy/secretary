import { expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAuth } from './auth';
import { webDir } from './config';

test('onboarding: проверка Host, одноразовый pairing, имя Owner и старый вход', async () => {
  const home = mkdtempSync(join(tmpdir(), 'secretary-onboarding-'));
  const dist = join(import.meta.dir, '..', 'web', 'dist');
  const index = join(dist, 'index.html');
  const createdIndex = !existsSync(index);
  if (createdIndex) { mkdirSync(dist, { recursive: true }); writeFileSync(index, '<!doctype html><title>Secretary app</title>'); }
  const proc = Bun.spawn([process.execPath, 'index.ts'], { cwd: import.meta.dir, env: { ...process.env, HOME: home, SECRETARY_PORT: '0', SECRETARY_MCP_PORT: '0', SECRETARY_PREVIEW_PORT: '0' }, stdout: 'pipe', stderr: 'pipe' });
  try {
    const { value } = await proc.stdout.getReader().read();
    const url = new TextDecoder().decode(value).match(/http:\/\/[^\s]+/)![0];
    const form = code => { const data = new FormData(); data.set('code', code); return data; };

    const health = await fetch(new URL('/health', url));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, app: 'secretary' });
    expect(health.headers.get('set-cookie')).toBeNull();
    expect(health.headers.get('access-control-allow-origin')).toBe('*');

    const onboarding = await fetch(new URL('/', url));
    expect(onboarding.status).toBe(200);
    const onboardingHtml = await onboarding.text();
    expect(onboardingHtml).toContain('id="name-step"');
    expect(onboardingHtml).toContain('Как тебя зовут');
    expect((await fetch(new URL('/settings/owner', url))).status).toBe(401);

    const wrong = await fetch(new URL('/pair', url), { method: 'POST', headers: { Accept: 'application/json' }, body: form('WRONG') });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get('set-cookie')).toBeNull();
    expect(await wrong.text()).toContain('Неверный или просроченный код');

    const auth = openAuth(join(home, '.secretary'));
    const code = auth.createCode();
    const paired = await fetch(new URL('/pair', url), { method: 'POST', headers: { Accept: 'application/json' }, body: form(code) });
    expect(paired.status).toBe(200);
    const cookie = paired.headers.get('set-cookie')!;
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    const token = cookie.match(/secretary=([a-f0-9]{64})/)![1];
    expect((await fetch(new URL('/pair', url), { method: 'POST', headers: { Accept: 'application/json' }, body: form(code) })).status).toBe(401);

    const headers = { cookie: `secretary=${token}`, 'Content-Type': 'application/json' };
    const before = await fetch(new URL('/settings/owner', url), { headers });
    expect(await before.json()).toEqual({ name: '' });
    const invalid = await fetch(new URL('/settings/owner', url), { method: 'PUT', headers, body: JSON.stringify({ name: '   ' }) });
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toContain('Введите имя');
    const saved = await fetch(new URL('/settings/owner', url), { method: 'PUT', headers, body: JSON.stringify({ name: 'Миша' }) });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ name: 'Миша' });
    expect(await (await fetch(new URL('/settings/owner', url), { headers })).json()).toEqual({ name: 'Миша' });
    expect(existsSync(join(home, '.secretary', 'owner.json'))).toBe(false);

    // Тело больше 1 КБ не принимается.
    const huge = await fetch(new URL('/settings/owner', url), { method: 'PUT', headers, body: JSON.stringify({ name: 'а'.repeat(2000) }) });
    expect(huge.status).toBe(413);

    // Ошибка файловой системы не отдаёт пути и коды ошибок.
    const folder = join(home, '.secretary');
    chmodSync(folder, 0o500);
    const failed = await fetch(new URL('/settings/owner', url), { method: 'PUT', headers, body: JSON.stringify({ name: 'Михаил' }) });
    chmodSync(folder, 0o700);
    expect(failed.status).toBe(400);
    const failure = await failed.text();
    expect(failure).not.toContain(home);
    expect(failure).not.toContain('EACCES');
    const agents = readFileSync(join(home, '.secretary', 'AGENTS.md'), 'utf8');
    expect(agents).toContain('Предпочтения владельца');
    expect(agents).toContain('Владельца зовут **Миша**');

    const app = await fetch(new URL('/', url), { headers: { cookie: `secretary=${token}` } });
    expect(app.status).toBe(200);
    const appHtml = await app.text();
    expect(appHtml).not.toContain('id="name-step"');
    expect(appHtml).not.toContain('Как тебя зовут');
  } finally {
    proc.kill(); await proc.exited;
    rmSync(home, { recursive: true, force: true });
    if (createdIndex) { rmSync(index, { force: true }); try { rmdirSync(dist); } catch {} }
  }
});

test('onboarding отдаёт скрипты из web/public даже без web/dist', async () => {
  const web = mkdtempSync(join(tmpdir(), 'secretary-web-'));
  const publicDir = join(web, 'public');
  mkdirSync(publicDir);
  for (const name of ['login.js', 'onboarding.js'])
    writeFileSync(join(publicDir, name), readFileSync(join(webDir, 'public', name)));
  const home = mkdtempSync(join(tmpdir(), 'secretary-onboarding-'));
  const proc = Bun.spawn([process.execPath, 'index.ts'], { cwd: import.meta.dir, env: { ...process.env, HOME: home, SECRETARY_PORT: '0', SECRETARY_MCP_PORT: '0', SECRETARY_PREVIEW_PORT: '0', SECRETARY_WEB_DIR: web }, stdout: 'pipe', stderr: 'pipe' });
  try {
    const { value } = await proc.stdout.getReader().read();
    const url = new TextDecoder().decode(value).match(/http:\/\/[^\s]+/)![0];
    expect(existsSync(join(web, 'dist'))).toBe(false);
    for (const name of ['login.js', 'onboarding.js']) {
      const script = await fetch(new URL(`/${name}`, url));
      expect(script.status).toBe(200);
      expect(await script.text()).toBe(readFileSync(join(webDir, 'public', name), 'utf8'));
    }
    const page = await fetch(new URL('/', url));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('id="name-step"');
  } finally {
    proc.kill(); await proc.exited;
    rmSync(web, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
