import { lstatSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { validNodeFolder } from './node-folder.js';

// Only called during creation, never during dispatch, resume or recovery.
export function prepareFolder(folder:string, create:boolean) {
  const home=homedir();
  if (!validNodeFolder(folder,process.platform) || folder.length>4096 ||
      folder.split(process.platform==='win32'?/[\\/]/:/\//).includes('..')) throw Error('Неверный путь');
  if (statSync(folder,{throwIfNoEntry:false})?.isDirectory()) return;
  if (!create) throw Error('Папка прежней сессии отсутствует. Восстановите её или выберите другой путь.');
  const path=relative(home,folder);
  if (!path || isAbsolute(path) || path.split(sep).some(part=>part.startsWith('.')))
    throw Error('Для новой папки выберите обычный каталог внутри домашней папки');
  let dir=home;
  for (const part of path.split(sep)) {
    dir=join(dir,part);
    const entry=lstatSync(dir,{throwIfNoEntry:false});
    if (!entry) mkdirSync(dir,{mode:0o700});
    else if (!entry.isDirectory()) throw Error('В пути есть файл или ссылка');
  }
}
