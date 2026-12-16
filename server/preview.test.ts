import { test, expect } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanPreviews, previewResponse, publishHtml, createApp, updateApp, listApps, setAppPinned, deleteApp } from './preview';

test('публикация сохраняет снимок и отдаёт ресурсы до истечения срока', async () => {
  const root = await mkdtemp(join(tmpdir(), 'preview-test-'));
  try {
    const source = join(root, 'source');
    await mkdir(source);
    await writeFile(join(source, 'index.html'), '<script src="app.js"></script>');
    await writeFile(join(source, 'app.js'), 'console.log(1)');
    const result = await publishHtml(source, root, 'https://preview.example.com');
    const id = new URL(result.url).pathname.split('/')[1];
    await writeFile(join(source, 'app.js'), 'changed');
    const page = await previewResponse(new Request(result.url), root);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("'unsafe-inline'");
    expect(page.headers.get('set-cookie')).toBeNull();
    expect(await (await previewResponse(new Request(result.url + 'app.js'), root)).text()).toBe('console.log(1)');
    expect((await previewResponse(new Request(result.url + '.expires'), root)).status).toBe(404);
    expect((await previewResponse(new Request(result.url, { method: 'POST' }), root)).status).toBe(404);
    await writeFile(join(root, 'preview', id, '.expires'), new Date(0).toISOString());
    expect((await previewResponse(new Request(result.url), root)).status).toBe(404);
    await cleanPreviews(root);
    expect(await readFile(join(root, 'preview', id, '.expires')).catch(() => null)).toBeNull();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('публикация отклоняет ненастроенный адрес и символические ссылки', async () => {
  const root = await mkdtemp(join(tmpdir(), 'preview-test-'));
  try {
    const html = join(root, 'page.html');
    await writeFile(html, 'hello');
    await expect(publishHtml(html, root, '')).rejects.toThrow('Публикация не настроена');
    const result = await publishHtml(html, root, 'https://preview.example.com');
    expect(await (await previewResponse(new Request(result.url), root)).text()).toBe('hello');
    const source = join(root, 'source');
    await mkdir(source);
    await symlink(html, join(source, 'index.html'));
    await expect(publishHtml(source, root, 'https://preview.example.com')).rejects.toThrow();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('приложение сохраняет адрес и закрепление при обновлении, обычный preview закрепить нельзя', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apps-test-'));
  const base = 'https://preview.example.com';
  const html = join(root, 'index.html');
  try {
    await writeFile(html, 'first');
    const page = await publishHtml(html, root, base);
    await expect(setAppPinned(new URL(page.url).pathname.split('/')[1], true, root, base)).rejects.toThrow();
    const app = await createApp('Кино', html, root, base);
    expect(await listApps(root, base)).toEqual([app]);
    const read = () => previewResponse(new Request(app.url), root);
    expect(await (await read()).text()).toBe('first');
    const pinned = await setAppPinned(app.id, true, root, base);
    expect(pinned.expires_at).toBeNull();
    await cleanPreviews(root);
    await expect(updateApp(app.id, { path: root + '/absent.html' }, root, base)).rejects.toThrow();
    expect(await (await read()).text()).toBe('first');
    await writeFile(html, 'second');
    expect(await updateApp(app.id, { path: html, name: 'Фильм' }, root, base)).toEqual({ ...pinned, name: 'Фильм' });
    expect(await (await read()).text()).toBe('second');
    const unpinned = await setAppPinned(app.id, false, root, base);
    expect(Date.parse(unpinned.expires_at!)).toBeGreaterThan(Date.now() + 23 * 3600000);
    await deleteApp(app.id, root, base);
    expect((await read()).status).toBe(404);
    expect(await listApps(root, base)).toEqual([]);
    expect((await previewResponse(new Request(page.url), root)).status).toBe(200);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('истёкшее приложение нельзя открыть или закрепить до очистки', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apps-test-'));
  const base = 'https://preview.example.com';
  try {
    const html = join(root, 'index.html');
    await writeFile(html, 'app');
    const app = await createApp('Кино', html, root, base);
    const file = join(root, 'preview', app.id, '.expires');
    const manifest = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...manifest, expires_at: new Date(0).toISOString() }));
    expect((await previewResponse(new Request(app.url), root)).status).toBe(404);
    await expect(setAppPinned(app.id, true, root, base)).rejects.toThrow();
    expect(await listApps(root, base)).toEqual([]);
    await cleanPreviews(root);
    expect(await Bun.file(file).exists()).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('потеря index.html видна в списке, обновление восстанавливает приложение по тому же адресу', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apps-test-'));
  const base = 'https://preview.example.com';
  try {
    const html = join(root, 'index.html');
    await writeFile(html, 'movie');
    const app = await createApp('Кино', html, root, base);
    const dir = join(root, 'preview', app.id);
    const { revision } = JSON.parse(await readFile(join(dir, '.expires'), 'utf8'));
    await rm(join(dir, '.' + revision, 'index.html'));
    expect(await listApps(root, base)).toEqual([{ ...app, available: false }]);
    await expect(setAppPinned(app.id, true, root, base)).rejects.toThrow();
    expect(await updateApp(app.id, { path: html }, root, base)).toEqual(app);
    expect(await (await previewResponse(new Request(app.url), root)).text()).toBe('movie');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('повреждённая запись не блокирует список и очистку остальных публикаций', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apps-test-'));
  const base = 'https://preview.example.com';
  try {
    const html = join(root, 'index.html');
    await writeFile(html, 'movie');
    const first = await createApp('Первое', html, root, base);
    const second = await createApp('Второе', html, root, base);
    await writeFile(join(root, 'preview', first.id, '.expires'), '{');
    await cleanPreviews(root);
    expect(await listApps(root, base)).toEqual([second]);
    expect((await previewResponse(new Request(first.url), root)).status).toBe(404);
  } finally { await rm(root, { recursive: true, force: true }); }
});
