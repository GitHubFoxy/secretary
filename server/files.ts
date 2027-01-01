import { maxFiles, maxPhotos, fileLimit, photoLimit } from './attachment-limits.js';
import type { Image } from './images';
import { copyFile, mkdir, open, rename, rm } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { secretaryFolder } from './config';

const maxSize = 100 * 1024 * 1024;
const fileIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export type FileAttachment = { file: true; caption?: string; id: string; name: string; size: number; type: string };

function safeName(name: string) {
  let safe = name.split(/[\\/]/).pop()!.replace(/\.\./g, '').replace(/[\x00-\x1f\x7f]/g, '').trim();
  while (Buffer.byteLength(safe) > 200) safe = Array.from(safe).slice(0, -1).join('');
  return !safe || safe === '.' ? 'file' : safe;
}

export function filePath(file: FileAttachment, root = secretaryFolder) {
  return join(root, 'files', file.id, file.name);
}

function uploadId(scope:string, key:string) {
  if (!fileIdPattern.test(key)) throw new Error('Неверный ключ загрузки');
  const bytes = createHash('sha256').update(scope + ':' + key).digest();
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return bytes.subarray(0,16).toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/,'$1-$2-$3-$4-');
}

export async function saveFile(request: Request, root = secretaryFolder, scope?:string): Promise<FileAttachment> {
  const url = new URL(request.url);
  const name = safeName(url.searchParams.get('name') || 'file');
  const key = request.headers.get('X-Upload-Id');
  const expected = request.headers.get('X-Upload-Size');
  if (key !== null && (!scope || !expected || !/^\d+$/.test(expected) || Number(expected)>maxSize))
    throw new Error('Неверные параметры загрузки');
  const id = key === null ? randomUUID() : uploadId(scope!, key);
  const file: FileAttachment = { file:true, id, name, size:0, type:request.headers.get('content-type') || 'application/octet-stream' };
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxSize)) throw new Error('Файл превышает 100 МБ');
  const dir = join(root, 'files', '.tmp-' + randomUUID());
  const destination = join(root,'files',id);
  await mkdir(join(root, 'files'), { recursive:true });
  await mkdir(dir);
  try {
    const output = await open(join(dir,name), 'wx');
    try {
      if (request.body) for await (const chunk of request.body) {
        file.size += chunk.length;
        if (file.size > maxSize) throw new Error('Файл превышает 100 МБ');
        await output.writeFile(chunk);
      }
    } finally { await output.close(); }
    if ((declared !== null && file.size !== Number(declared)) || (key && file.size !== Number(expected)))
      throw new Error('Загрузка прервалась');
    // Publish only a complete directory. Concurrent retries cannot replace a nonempty one.
    try { await rename(dir, destination); }
    catch (error) {
      if (!key || !['ENOTEMPTY','EEXIST','EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      const original = Bun.file(filePath(file,root));
      if (!await original.exists() || original.size !== file.size ||
          await checksum(original) !== await checksum(Bun.file(join(dir,name))))
        throw new Error('Ключ загрузки уже занят другим файлом');
    }
    return file;
  } finally { await rm(dir, {recursive:true, force:true}); }
}

async function checksum(file:Blob) {
  const hash = createHash('sha256');
  for await (const chunk of file.stream()) hash.update(chunk);
  return hash.digest('hex');
}

// A file the agent shows the owner is copied, so later edits to the original do not change the chat.
function describeFile(path: string): FileAttachment {
  const name = safeName(basename(path));
  if ([basename(path), name].some(value => /\.csv$/i.test(value))) {
    throw new Error('Владельцу нельзя отправлять CSV. Покажи таблицу в сообщении.');
  }
  let stat;
  try { stat = statSync(path); } catch { throw new Error(`Файл не найден: ${path}`); }
  if (!stat.isFile()) throw new Error(`Это не файл: ${path}`);
  return { file:true, id:randomUUID(), name, size:stat.size, type:Bun.file(path).type };
}

export async function storeFiles(items: {path:string; caption?:string}[], photosOnly:boolean, root = secretaryFolder) {
  const files = items.map(({path, caption}) => {
    const file = describeFile(path);
    if (photosOnly && !file.type.startsWith('image/')) throw Error('В альбом можно добавить только изображения');
    if (caption) file.caption = caption;
    return file;
  });
  const created: string[] = [];
  try {
    await mkdir(join(root,'files'), {recursive:true});
    for (const [index,file] of files.entries()) {
      const dir = join(root,'files',file.id);
      await mkdir(dir);
      created.push(dir);
      await copyFile(items[index].path, filePath(file,root));
    }
    return files;
  } catch (error) {
    await Promise.all(created.map(dir => rm(dir,{recursive:true,force:true})));
    throw error;
  }
}

export function validateFiles(value: unknown, root = secretaryFolder, images: Image[] = []): FileAttachment[] {
  if (value === undefined) value = [];
  if (!Array.isArray(value) || value.length > maxPhotos) throw new Error(photoLimit);
  const photos = images.filter(image => !image.video);
  const originals = new Set(photos.map(image => image.originalId).filter(Boolean));
  // Кадры одного видео считаются одним вложением, даже без оригинала.
  const videos = new Set(images.filter(image => image.video).map(image => image.originalId));
  let others = videos.size;
  for (const file of value) {
    if (file?.id && videos.delete(file.id)) continue;
    if (typeof file?.type === 'string' && file.type.startsWith('image/') && originals.delete(file.id)) continue;
    others++;
  }
  if (others && photos.length + others > maxFiles) throw new Error(fileLimit);
  return value.map(file => {
    if (!file || file.file !== true || typeof file.id !== 'string' || !fileIdPattern.test(file.id) || typeof file.name !== 'string' || safeName(file.name) !== file.name || typeof file.type !== 'string' || file.type.length > 255 || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > maxSize) throw new Error('Некорректное вложение');
    let stat;
    try { stat = statSync(filePath(file, root)); } catch { throw new Error('Файл не найден'); }
    if (!stat.isFile() || stat.size !== file.size) throw new Error('Некорректный размер файла');
    return {file:true, id:file.id, name:file.name, size:file.size, type:file.type};
  });
}

// Картинки и видео открываются в браузере, остальное скачивается: загруженный HTML или SVG
// не должен исполняться на адресе приложения, где есть вход.
export async function fileResponse(id: string, encodedName: string, download = false, root = secretaryFolder, preview = false, range?: string | null): Promise<Response | null> {
  let name: string;
  try { name = decodeURIComponent(encodedName); } catch { return null; }
  if (!fileIdPattern.test(id) || safeName(name) !== name) return null;
  const file = Bun.file(join(root, 'files', id, name));
  if (!(await file.exists())) return null;
  if (preview) {
    if (download || !/\.html$/i.test(name)) return null;
    return new Response(file, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Disposition': 'inline', 'Content-Security-Policy': "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'", 'X-Frame-Options': 'SAMEORIGIN', 'Cache-Control': 'no-store' } });
  }
  const inline = !download && /^(image\/(?!svg)|video\/|audio\/)/.test(file.type);
  const disposition = inline ? 'inline' : `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
  const headers = new Headers({'Content-Type': file.type, 'Content-Disposition': disposition, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges':'bytes'});
  const match = range?.match(/^bytes=(\d*)-(\d*)$/i);
  if (!match || (!match[1] && !match[2])) return new Response(file, {headers});
  const size = file.size;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start > end) {
    headers.set('Content-Range', `bytes */${size}`);
    return new Response(null, {status:416, headers});
  }
  headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
  return new Response(file.slice(start, end + 1), {status:206, headers});
}
