import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { readdirSync, copyFileSync, existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  backupArchiveStats, compressBackup, readBackupBlock, restoreBackupArchive, verifyBackupArchive,
} from './backup-archive';

function makeBackup(dir: string) {
  const source = join(dir, 'source.sqlite');
  const db = new Database(source, { create: true });
  db.run('CREATE TABLE words (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO words(value) VALUES (?)');
  db.transaction(() => {
    for (let i = 0; i < 2000; i++) insert.run('повторяющиеся данные ' + (i % 13) + ' ' + 'x'.repeat(i % 97) + ' ' + String.fromCharCode(0x400 + (i % 50)));
  })();
  db.close();
  return source;
}

function sha(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

test('сжатие и восстановление проверенной резервной копии байт-в-байт по блокам', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-backup-archive-'));
  try {
    const source = makeBackup(dir);
    const archive = join(dir, 'source.sqlite.zst');
    const restored = join(dir, 'restored.sqlite');
    const sourceHash = sha(source);
    const sourceBytes = readFileSync(source);
    const stats = compressBackup(source, archive, { blockBytes: 4096, zstdLevel: 3 });
    expect(stats.originalSize).toBe(sourceBytes.length);
    expect(stats.compressedSize).toBe(statSync(archive).size);
    expect(stats.blocks).toBe(Math.ceil(sourceBytes.length / 4096));
    expect(stats.ratio).toBeGreaterThan(0.3);
    expect(sha(source)).toBe(sourceHash);
    expect(verifyBackupArchive(archive)).toEqual(stats);
    expect(backupArchiveStats(archive)).toEqual(stats);

    for (let i = 0; i < stats.blocks; i++) {
      const expected = sourceBytes.subarray(i * 4096, Math.min((i + 1) * 4096, sourceBytes.length));
      expect(readBackupBlock(archive, i).equals(expected)).toBe(true);
    }
    expect(() => readBackupBlock(archive, stats.blocks)).toThrow();

    const restoredStats = restoreBackupArchive(archive, restored);
    expect(restoredStats).toEqual(stats);
    expect(sha(restored)).toBe(sourceHash);
    expect(readFileSync(restored).equals(sourceBytes)).toBe(true);
    expect(() => restoreBackupArchive(archive, restored)).toThrow();
    expect(sha(restored)).toBe(sourceHash);

    writeFileSync(restored, 'не трогать');
    restoreBackupArchive(archive, restored, { overwrite: true });
    expect(sha(restored)).toBe(sourceHash);
    expect(() => compressBackup(source, archive)).toThrow();
    expect(existsSync(archive)).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('повреждение или обрезка архива резервной копии отклоняются до создания назначения', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-backup-corrupt-'));
  try {
    const source = makeBackup(dir);
    const archive = join(dir, 'source.sqlite.zst');
    compressBackup(source, archive, { blockBytes: 4096 });
    const bytes = readFileSync(archive);
    const corrupt = join(dir, 'corrupt.zst');
    const copy = Buffer.from(bytes);
    copy[90] ^= 0xff;
    writeFileSync(corrupt, copy);
    expect(() => verifyBackupArchive(corrupt)).toThrow();
    const dest = join(dir, 'never.sqlite');
    expect(() => restoreBackupArchive(corrupt, dest)).toThrow();
    expect(existsSync(dest)).toBe(false);

    const truncated = join(dir, 'truncated.zst');
    copyFileSync(archive, truncated);
    truncateSync(truncated, statSync(truncated).size - 10);
    expect(() => verifyBackupArchive(truncated)).toThrow();
    expect(() => restoreBackupArchive(truncated, dest)).toThrow();
    expect(existsSync(dest)).toBe(false);

    const indexCorrupt = join(dir, 'index.zst');
    const indexCopy = Buffer.from(bytes);
    indexCopy[indexCopy.length - 32 - 24 + 8] ^= 0x01;
    writeFileSync(indexCorrupt, indexCopy);
    expect(() => verifyBackupArchive(indexCorrupt)).toThrow();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('неповреждённый не-SQLite файл не проходит проверку резервной копии по умолчанию', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-backup-bad-'));
  try {
    const source = join(dir, 'bad.sqlite');
    const archive = join(dir, 'bad.zst');
    writeFileSync(source, 'это не база данных');
    expect(() => compressBackup(source, archive)).toThrow();
    expect(existsSync(archive)).toBe(false);
    const stats = compressBackup(source, archive, { verifySqlite: false, verifyArchive: false, blockBytes: 1024 });
    expect(stats.originalSize).toBeGreaterThan(0);
    const restored = join(dir, 'restored')
    restoreBackupArchive(archive, restored, { verifySqlite: false });
    expect(readFileSync(restored, 'utf8')).toBe('это не база данных');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('бэкап отказывается при непустом WAL или журнале исходника', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-backup-wal-'));
  try {
    const source = join(dir, 'source.sqlite');
    const archive = join(dir, 'source.zst');
    const db = new Database(source, { create: true });
    db.run('PRAGMA journal_mode = WAL');
    db.run('CREATE TABLE t (x TEXT)');
    db.run("INSERT INTO t VALUES ('pending')");
    const wal = source + '-wal';
    expect(existsSync(wal)).toBe(true);
    expect(statSync(wal).size).toBeGreaterThan(0);
    expect(() => compressBackup(source, archive)).toThrow();
    expect(existsSync(archive)).toBe(false);
    db.close();

    const journalSource = join(dir, 'journal.sqlite');
    copyFileSync(join(dir, 'source.sqlite'), journalSource);
    rmSync(join(dir, 'source.sqlite-wal'), { force: true });
    rmSync(join(dir, 'source.sqlite-shm'), { force: true });
    writeFileSync(journalSource + '-journal', 'hot-journal');
    expect(() => compressBackup(journalSource, join(dir, 'journal.zst'))).toThrow();
    expect(existsSync(join(dir, 'journal.zst'))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('восстановление бэкапа отказывает при старых sidecar назначения и не удаляет их', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-backup-sidecars-'));
  try {
    const source = makeBackup(dir);
    const archive = join(dir, 'source.zst');
    compressBackup(source, archive, { blockBytes: 4096 });
    const destination = join(dir, 'restored.sqlite');
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const sidecar = destination + suffix;
      writeFileSync(sidecar, 'stale');
      expect(() => restoreBackupArchive(archive, destination)).toThrow();
      expect(existsSync(destination)).toBe(false);
      expect(existsSync(sidecar)).toBe(true);
      expect(readFileSync(sidecar, 'utf8')).toBe('stale');
      rmSync(sidecar);
    }
    writeFileSync(destination, 'old-database');
    writeFileSync(destination + '-wal', 'stale-wal');
    expect(() => restoreBackupArchive(archive, destination, { overwrite: true })).toThrow();
    expect(readFileSync(destination, 'utf8')).toBe('old-database');
    expect(readFileSync(destination + '-wal', 'utf8')).toBe('stale-wal');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test('бэкап и восстановление базы в режиме WAL с пустым WAL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-backup-walmode-'));
  try {
    const source = join(dir, 'source.sqlite');
    const archive = join(dir, 'source.zst');
    const restored = join(dir, 'restored.sqlite');
    const db = new Database(source, { create: true });
    db.run('PRAGMA journal_mode = WAL');
    db.run('CREATE TABLE t (x TEXT)');
    db.run("INSERT INTO t VALUES ('wal-mode')");
    db.run('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    for (const suffix of ['-wal', '-shm']) rmSync(source + suffix, { force: true });
    const original = sha(source);
    compressBackup(source, archive, { blockBytes: 1024 });
    verifyBackupArchive(archive);
    restoreBackupArchive(archive, restored, { verifySqlite: true });
    expect(sha(restored)).toBe(original);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test('compressBackup отказывает для симлинка и hardlink источника', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-backup-links-'));
  try {
    const source = join(dir, 'source.sqlite');
    const db = new Database(source, { create: true });
    db.run('CREATE TABLE t (x TEXT)');
    db.run("INSERT INTO t VALUES ('one')");
    db.close();
    const symlink = join(dir, 'source-link.sqlite');
    symlinkSync(source, symlink);
    expect(() => compressBackup(symlink, join(dir, 'symlink.zst'))).toThrow();
    expect(existsSync(join(dir, 'symlink.zst'))).toBe(false);
    const aliasDir = join(dir, 'alias-dir');
    symlinkSync(dir, aliasDir, 'dir');
    const viaAlias = join(aliasDir, 'source.sqlite');
    const aliasArchive = join(dir, 'alias.zst');
    compressBackup(viaAlias, aliasArchive, { blockBytes: 1024 });
    expect(verifyBackupArchive(aliasArchive).originalSize).toBe(statSync(source).size);
    const hardlink = join(dir, 'source-hard.sqlite');
    linkSync(source, hardlink);
    expect(() => compressBackup(hardlink, join(dir, 'hard.zst'))).toThrow();
    expect(existsSync(join(dir, 'hard.zst'))).toBe(false);
    expect(() => compressBackup(source, join(dir, 'hard.zst'))).toThrow();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(process.getuid?.() === 0)('отказ открытия архива не оставляет временный каталог', () => {
  const dir = mkdtempSync(join(tmpdir(), 'restore-open-'));
  try {
    const archive = join(dir, 'unreadable.zst');
    writeFileSync(archive, 'test', {mode:0});
    expect(() => restoreBackupArchive(archive,join(dir, 'out.sqlite'))).toThrow(/EACCES/);
    expect(readdirSync(dir)).toEqual(['unreadable.zst']);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});
