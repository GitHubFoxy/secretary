import { lstatSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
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
