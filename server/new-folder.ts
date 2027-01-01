import { lstatSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep, posix, win32 } from 'node:path';
import { validNodeFolder } from './node-folder.js';

// Only called during creation, never during dispatch, resume or recovery.
export function prepareFolder(folder:string, maxNew:number) {
  const home=homedir();
  if (!validNodeFolder(folder,process.platform) || folder.length>4096 ||
      folder.split(process.platform==='win32'?/[\\/]/:/\//).includes('..')) throw Error('Неверный путь');
  if (statSync(folder,{throwIfNoEntry:false})?.isDirectory()) return;
  if (!Number.isSafeInteger(maxNew) || maxNew<1) throw Error('Папка прежней сессии отсутствует. Восстановите её или выберите другой путь.');
  const path=relative(home,folder);
  if (!path || isAbsolute(path) || path.split(sep).some(part=>part.startsWith('.')))
    throw Error('Для новой папки выберите обычный каталог внутри домашней папки');
  let dir=home;
  const parts=path.split(sep);
  for (const [index,part] of parts.entries()) {
    dir=join(dir,part);
    const entry=lstatSync(dir,{throwIfNoEntry:false});
    if (!entry && parts.length-index>maxNew) throw Error('Папка прежней сессии отсутствует');
    if (!entry) mkdirSync(dir,{mode:0o700});
    else if (!entry.isDirectory()) throw Error('В пути есть файл или ссылка');
  }
}

export function newFolderLimit(folder: string, platform: string, previous: {folder: string}[]) {
  const paths = platform === 'win32' ? win32 : posix;
  const key = (path: string) => {
    const canonical = paths.resolve(path).normalize('NFC');
    return platform === 'linux' ? canonical : canonical.toLowerCase();
  };
  // Never recreate a lost project, even as the parent of a new one.
  let limit = 4096;
  for (const row of previous) {
    const suffix = paths.relative(key(row.folder), key(folder));
    if (!suffix) return 0;
    const parts = suffix.split(paths.sep);
    if (!paths.isAbsolute(suffix) && parts[0] !== '..') limit = Math.min(limit, parts.length);
  }
  return limit;
}
