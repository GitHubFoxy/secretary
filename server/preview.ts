import { constants, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, rename, open, readdir, rm, writeFile, lstat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { basename, join } from 'node:path';
import { secretaryFolder, previewPort, previewUrl } from './config';

const lifetime = 24 * 60 * 60 * 1000;
const idPattern = /^[a-f0-9]{32}$/;
// Older Hosts delete any 32-hex directory with a non-ISO deadline on startup.
const appId = (id: string) => id.startsWith('app-') && idPattern.test(id.slice(4));
const maxSize = 100 * 1024 * 1024;

function origin(base: string | undefined) {
  if (!base) throw new Error('Публикация не настроена');
  const url = new URL(base);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.hostname === 'app.scrtrbot.ru') throw new Error('SECRETARY_PREVIEW_URL должен быть отдельным HTTPS origin');
  return url.origin;
}

const newId = () => randomBytes(16).toString('hex');
const tomorrow = () => new Date(Date.now() + lifetime).toISOString();

async function snapshot(path: string, folder: string) {
  const temp = join(folder, '.' + newId());
  let count = 0, size = 0;
  async function copy(source: string, target: string) {
    const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (info.isDirectory()) {
        await mkdir(target);
        // Read children through the open directory descriptor so a replaced source path cannot escape it.
        for (const name of await readdir(`/proc/self/fd/${handle.fd}`)) {
          if (name.startsWith('.')) throw new Error('Скрытые файлы и каталоги запрещены');
          await copy(`/proc/self/fd/${handle.fd}/${name}`, join(target, name));
        }
      } else if (info.isFile()) {
        if (++count > 1000 || (size += info.size) > maxSize) throw new Error('Превышен лимит: 1000 файлов или 100 МиБ');
        const data = await handle.readFile();
        if (data.length !== info.size) throw new Error('Файл изменился при копировании');
        await writeFile(target, data, { flag: 'wx' });
      } else throw new Error('Разрешены только обычные файлы и каталоги');
    } finally { await handle.close(); }
  }
  await mkdir(folder, { recursive: true });
  try {
    const info = await lstat(path);
    if (info.isDirectory()) {
      await copy(path, temp);
      if (!(await lstat(join(temp, 'index.html')).catch(() => null))?.isFile()) throw new Error('В каталоге нужен index.html');
    } else {
      if (!basename(path).toLowerCase().endsWith('.html')) throw new Error('Нужен HTML-файл');
      await mkdir(temp);
      await copy(path, join(temp, 'index.html'));
    }
    return temp;
  } catch (error) { await rm(temp, { recursive: true, force: true }); throw error; }
}

export async function publishHtml(path: string, root = secretaryFolder, base = previewUrl) {
  const host = origin(base);
  const id = newId();
  const folder = join(root, 'preview');
  const temp = await snapshot(path, folder);
  try {
    const expiresAt = tomorrow();
    await writeFile(join(temp, '.expires'), expiresAt, { flag: 'wx' });
    await rename(temp, join(folder, id));
    return { url: `${host}/${id}/`, expires_at: expiresAt };
  } catch (error) { await rm(temp, { recursive: true, force: true }); throw error; }
}

// Ordinary previews keep their original ISO deadline. Apps atomically publish
// a manifest pointing at an immutable snapshot inside the same directory.
type Manifest = { name: string; revision: string; expires_at: string | null };
function publication(dir: string): Manifest | undefined {
  let raw: string;
  try { raw = readFileSync(join(dir, '.expires'), 'utf8').trim(); }
  catch (error: any) { if (error.code === 'ENOENT') return; throw error; }
  if (!raw.startsWith('{')) return { name: '', revision: '', expires_at: raw };
  try {
    const entry = JSON.parse(raw);
    if (typeof entry?.revision === 'string' && idPattern.test(entry.revision)
      && typeof entry.name === 'string' && entry.name
      && (entry.expires_at === null || typeof entry.expires_at === 'string')) return entry;
  } catch { /* Leave a damaged manifest on disk for recovery. */ }
}

function active(entry: Manifest | undefined): entry is Manifest {
  return !!entry && (entry.expires_at === null || Date.parse(entry.expires_at) > Date.now());
}

function appName(name: string) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) throw new Error('Нужно название от 1 до 100 символов');
  return name.trim();
}

function available(dir: string, entry: Manifest) {
  const snapshot = join(dir, '.' + entry.revision);
  return lstatSync(snapshot, { throwIfNoEntry: false })?.isDirectory()
    && lstatSync(join(snapshot, 'index.html'), { throwIfNoEntry: false })?.isFile();
}

function describe(id: string, entry: Manifest, host: string) {
  return { id, name: entry.name, url: `${host}/${id}/`, pinned: entry.expires_at === null, expires_at: entry.expires_at };
}

export class AppNotFound extends Error {
  constructor() { super('Приложение недоступно или срок публикации истёк'); }
}

function lookup(id: string, root: string) {
  if (typeof id !== 'string' || !appId(id)) throw new AppNotFound();
  const dir = join(root, 'preview', id);
  const entry = publication(dir);
  if (!active(entry) || !entry.revision) throw new AppNotFound();
  return { dir, entry };
}

// Keep the metadata read/modify/rename synchronous in the Host process.
// Slow copying happens before lookup, so an update preserves concurrent pins.
function commit(dir: string, entry: Manifest) {
  const temp = join(dir, '.next');
  writeFileSync(temp, JSON.stringify(entry));
  renameSync(temp, join(dir, '.expires'));
}

export async function createApp(name: string, path: string, root = secretaryFolder, base = previewUrl) {
  const host = origin(base);
  const entry = { name: appName(name), revision: newId(), expires_at: tomorrow() };
  const folder = join(root, 'preview');
  const id = 'app-' + newId();
  const dir = join(folder, '.' + id);
  await mkdir(dir, { recursive: true });
  try {
    await rename(await snapshot(path, dir), join(dir, '.' + entry.revision));
    commit(dir, entry);
    await rename(dir, join(folder, id));
    return describe(id, entry, host);
  } catch (error) { await rm(dir, { recursive: true, force: true }); throw error; }
}

export async function listApps(root = secretaryFolder, base = previewUrl) {
  if (!base) return [];
  const host = origin(base);
  const folder = join(root, 'preview');
  await mkdir(folder, { recursive: true });
  const apps = [];
  for (const id of await readdir(folder)) {
    if (!appId(id)) continue;
    const dir = join(folder, id);
    const entry = publication(dir);
    if (!active(entry) || !entry.revision) continue;
    const app = describe(id, entry, host);
    apps.push(available(dir, entry) ? app : { ...app, available: false });
  }
  return apps.sort((a, b) => a.name.localeCompare(b.name));
}

export async function getApp(id: string, root = secretaryFolder, base = previewUrl) {
  const { dir, entry } = lookup(id, root);
  if (!available(dir, entry)) throw new AppNotFound();
  return describe(id, entry, origin(base));
}

export async function setAppPinned(id: string, pinned: boolean, root = secretaryFolder, base = previewUrl) {
  const host = origin(base);
  const { dir, entry } = lookup(id, root);
  const accessible = available(dir, entry);
  if (pinned && !accessible) throw new AppNotFound();
  if (pinned !== (entry.expires_at === null)) {
    entry.expires_at = pinned ? null : tomorrow();
    commit(dir, entry);
  }
  const app = describe(id, entry, host);
  return accessible ? app : { ...app, available: false };
}

export async function updateApp(id: string, changes: { name?: string; path?: string }, root = secretaryFolder, base = previewUrl) {
  const host = origin(base);
  const name = changes.name === undefined ? undefined : appName(changes.name);
  if (!name && !changes.path) throw new Error('Нужно название или путь');
  lookup(id, root);
  const temp = changes.path ? await snapshot(changes.path, join(root, 'preview')) : undefined;
  try {
    const { dir, entry } = lookup(id, root);
    if (name) entry.name = name;
    const previous = entry.revision;
    if (temp) {
      entry.revision = newId();
      renameSync(temp, join(dir, '.' + entry.revision));
    }
    commit(dir, entry);
    if (temp) await rm(join(dir, '.' + previous), { recursive: true, force: true });
    return describe(id, entry, host);
  } finally { if (temp) await rm(temp, { recursive: true, force: true }); }
}

async function discard(dir: string) {
  const trash = dir + '.deleted';
  renameSync(dir, trash);
  await rm(trash, { recursive: true, force: true });
}

export async function deleteApp(id: string, root = secretaryFolder, base = previewUrl) {
  origin(base);
  await discard(lookup(id, root).dir);
}

export async function cleanPreviews(root = secretaryFolder) {
  const folder = join(root, 'preview');
  await mkdir(folder, { recursive: true });
  for (const id of await readdir(folder)) {
    if (!idPattern.test(id) && !appId(id)) continue;
    const dir = join(folder, id);
    const entry = publication(dir);
    if (entry && !active(entry)) await discard(dir);
  }
}

export async function previewResponse(req: Request, root = secretaryFolder) {
  const missing = () => new Response('Not found', { status: 404 });
  if (req.method !== 'GET' && req.method !== 'HEAD') return missing();
  // Inspect the raw URL before URL normalisation removes dot segments.
  const raw = req.url.split('?')[0].replace(/^https?:\/\/[^/]+/, '');
  if (/%(?:2e|2f|5c)/i.test(raw)) return missing();
  let parts: string[];
  try { parts = raw.split('/').slice(1).map(decodeURIComponent); } catch { return missing(); }
  const id = parts.shift() || '';
  if ((!idPattern.test(id) && !appId(id)) || parts.some(p => p.startsWith('.') || p.includes('/') || p.includes('\\'))) return missing();
  if (parts.at(-1) === '') parts[parts.length - 1] = 'index.html';
  if (!parts.length || parts.some(p => !p)) return missing();
  try {
    const folder = join(root, 'preview', id);
    const entry = publication(folder);
    if (!active(entry) || (appId(id) && (!entry.revision || !available(folder, entry)))) return missing();
    let current = entry.revision ? join(folder, '.' + entry.revision) : folder;
    for (const part of parts) {
      current = join(current, part);
      if ((await lstat(current)).isSymbolicLink()) return missing();
    }
    if (!(await lstat(current)).isFile()) return missing();
    const file = Bun.file(current);
    return new Response(req.method === 'HEAD' ? null : file, { headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self' https: data: blob: 'unsafe-inline' 'unsafe-eval'; frame-ancestors 'none'; base-uri 'self'" } });
  } catch { return missing(); }
}

export function servePreview(root = secretaryFolder, port = previewPort) {
  void cleanPreviews(root).catch(console.error);
  const timer = setInterval(() => void cleanPreviews(root).catch(console.error), 60 * 60 * 1000);
  timer.unref();
  return Bun.serve({ hostname: '127.0.0.1', port, fetch: req => previewResponse(req, root) });
}
