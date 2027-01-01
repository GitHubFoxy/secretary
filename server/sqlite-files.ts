import {
  chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, realpathSync, rmSync, statSync, unlinkSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

export const SQLITE_SIDECARS = ['-wal', '-shm', '-journal'] as const;

export function assertNoDestinationSidecars(destination: string) {
  for (const suffix of SQLITE_SIDECARS) {
    const path = destination + suffix;
    if (existsSync(path))
      throw new Error('Рядом с назначением есть ' + suffix + ': ' + path + '; удаление и перезапись запрещены');
  }
}

export function assertNoPendingSqliteSidecars(path: string, phase: string) {
  if (existsSync(path + '-journal'))
    throw new Error('У базы есть незавершённый журнал SQLite (' + phase + ')');
  const wal = path + '-wal';
  if (existsSync(wal) && statSync(wal).size > 0)
    throw new Error('У базы есть несохранённый WAL SQLite (' + phase + ')');
}

export function snapshotFile(path: string) {
  const stat = statSync(path, { bigint: true });
  return {
    dev: stat.dev, ino: stat.ino, size: stat.size, nlink: stat.nlink,
    mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs,
  };
}

export function sameSnapshot(a: ReturnType<typeof snapshotFile>, b: ReturnType<typeof snapshotFile>) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.nlink === b.nlink && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

export function canonicalRegularSource(path: string) {
  if (!existsSync(path)) throw new Error('Исходный файл не найден');
  const target = lstatSync(path);
  if (target.isSymbolicLink()) throw new Error('Исходный файл не должен быть символической ссылкой');
  if (!target.isFile()) throw new Error('Исходный путь должен быть обычным файлом');
  const real = realpathSync(path);
  const stat = statSync(real);
  if (stat.nlink !== 1) throw new Error('Исходный файл не должен иметь жёстких ссылок');
  return real;
}

export function canonicalDestination(source: string, destination: string) {
  const sourceReal = realpathSync(source);
  const resolved = resolve(destination);
  for (const suffix of SQLITE_SIDECARS) {
    const sidecar = sourceReal + suffix;
    if (resolved === sidecar || resolved.startsWith(sidecar + sep))
      throw new Error('Назначение занимает служебный путь источника ' + suffix);
  }
  const parent = dirname(resolved);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const parentReal = realpathSync(parent);
  if (resolve(parent) !== parentReal && parentReal === dirname(sourceReal))
    throw new Error('Родительский каталог назначения — алиас каталога источника');
  const destPath = join(parentReal, basename(resolved));
  if (destPath === sourceReal) throw new Error('Пути источника и назначения совпадают');
  let target: ReturnType<typeof lstatSync> | null = null;
  try { target = lstatSync(destPath); } catch (error: any) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (target) {
    if (target.isSymbolicLink()) throw new Error('Назначение не должно быть символической ссылкой');
    if (!target.isFile()) throw new Error('Назначение должно быть обычным файлом');
    const sourceStat = statSync(source);
    if (target.dev === sourceStat.dev && target.ino === sourceStat.ino)
      throw new Error('Назначение совпадает с источником (алиас)');
  }
  return { sourceReal, parentReal, destPath };
}

export function createPrivateTempDir(parentReal: string, prefix: string) {
  const dir = mkdtempSync(join(parentReal, prefix));
  chmodSync(dir, 0o700);
  return dir;
}

export function fsyncFile(path: string) {
  const fd = openSync(path, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function fsyncDirectory(path: string) {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function removeOwnTempDir(dir: string) {
  rmSync(dir, { recursive: true, force: true });
}

export function removeEmptyOwnSidecars(path: string) {
  for (const suffix of SQLITE_SIDECARS) {
    const sidecar = path + suffix;
    if (!existsSync(sidecar)) continue;
    if (suffix !== '-shm' && statSync(sidecar).size !== 0)
      throw new Error('У временной базы остались несохранённые данные ' + suffix);
    unlinkSync(sidecar);
  }
}
