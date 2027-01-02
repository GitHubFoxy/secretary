import { archiveEvents } from './archive-events';
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, writeEvent } from './database';
import { eventById, restoreArchivedEvents, verifyEventArchive } from './event-archive';
import { compactDatabase } from './sqlite-compact';

function sha(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

test('compact сохраняет rowid, байты событий, архив и поиск', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-compact-'));
  try {
    const source = join(dir, 'source.sqlite');
    const destination = join(dir, 'compact.sqlite');
    const restored = join(dir, 'restored.sqlite');
    let db = openDatabase(source);
    const ids: number[] = [];
    for (let i = 0; i < 20; i++) ids.push(writeEvent(db, 1, { type: 'result', result: 'сообщение ' + i + ' ' + 'x'.repeat(200) }));
    ids.push(writeEvent(db, 2, { type: 'user', message: { role: 'user', content: 'вторая сессия' } }));
    db.run('DELETE FROM events WHERE rowid = ?', [ids[5]]);
    archiveEvents(db, { keepRecent: 2, blockBytes: 1024 });
    const before = db.query('SELECT rowid, session_id, time, hex(CAST(json AS BLOB)) AS bytes FROM events ORDER BY rowid').all();
    const archiveBefore = db.query('SELECT event_rowid, session_id, time, block_id, offset, length FROM event_archive_index ORDER BY event_rowid').all();
    const blocksBefore = db.query('SELECT id, session_id, sha256, data FROM event_archive_blocks ORDER BY id').all();
    db.close();

    const sourceHash = sha(source);
    const result = compactDatabase(source, destination);
    expect(result.sourceSize).toBeGreaterThan(0);
    expect(result.destinationSize).toBeGreaterThan(0);
    expect(sha(source)).toBe(sourceHash);
    expect(existsSync(destination)).toBe(true);
    expect(() => compactDatabase(source, destination)).toThrow();

    db = openDatabase(destination);
    try {
      expect(db.query('SELECT rowid, session_id, time, hex(CAST(json AS BLOB)) AS bytes FROM events ORDER BY rowid').all()).toEqual(before);
      expect(db.query('SELECT event_rowid, session_id, time, block_id, offset, length FROM event_archive_index ORDER BY event_rowid').all()).toEqual(archiveBefore);
      expect(db.query('SELECT id, session_id, sha256, data FROM event_archive_blocks ORDER BY id').all()).toEqual(blocksBefore);
      expect(db.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
      expect(verifyEventArchive(db).events).toBeGreaterThan(0);
      for (const id of ids.slice(0, 3)) expect(eventById(db, id)).toBeTruthy();
      const summary = restoreArchivedEvents(db);
      expect(summary.events).toBeGreaterThan(0);
      expect(db.query('SELECT count(*) AS n FROM events').get()).toEqual({ n: ids.length - 1 });
    } finally { db.close(); }

    const second = join(dir, 'compact-overwrite.sqlite');
    compactDatabase(source, second);
    const secondHash = sha(second);
    compactDatabase(source, second, { overwrite: true });
    expect(sha(second)).toBe(secondHash);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test('compact отказывает при sidecar назначения, алиасах и не чистит чужие файлы', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-compact-safety-'));
  try {
    const source = join(dir, 'source.sqlite');
    let db = openDatabase(source);
    writeEvent(db, 1, { type: 'result', result: 'данные' });
    db.close();
    const sourceHash = sha(source);
    const destination = join(dir, 'compact.sqlite');
    const unrelated = join(dir, '.tmp-unrelated');
    writeFileSync(unrelated, 'keep');
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const sidecar = destination + suffix;
      writeFileSync(sidecar, 'stale');
      expect(() => compactDatabase(source, destination)).toThrow();
      expect(existsSync(destination)).toBe(false);
      expect(readFileSync(sidecar, 'utf8')).toBe('stale');
      rmSync(sidecar);
    }
    writeFileSync(destination, 'old');
    writeFileSync(destination + '-wal', 'stale-wal');
    expect(() => compactDatabase(source, destination, { overwrite: true })).toThrow();
    expect(readFileSync(destination, 'utf8')).toBe('old');
    expect(readFileSync(destination + '-wal', 'utf8')).toBe('stale-wal');
    rmSync(destination); rmSync(destination + '-wal');

    const aliasDir = join(dir, 'alias');
    symlinkSync(dir, aliasDir);
    expect(() => compactDatabase(source, join(aliasDir, 'source.sqlite'), { overwrite: true })).toThrow();
    expect(() => compactDatabase(source, join(aliasDir, 'other.sqlite'))).toThrow();
    expect(existsSync(join(dir, 'other.sqlite'))).toBe(false);
    expect(sha(source)).toBe(sourceHash);
    const linked = join(dir, 'hardlink.sqlite');
    linkSync(source, linked);
    expect(() => compactDatabase(source, source, { overwrite: true })).toThrow();
    expect(() => compactDatabase(linked, join(dir, 'hardlink-copy.sqlite'), { overwrite: true })).toThrow();
    expect(sha(source)).toBe(sourceHash);
    unlinkSync(linked);
    const symlinkDest = join(dir, 'symlink.sqlite');
    symlinkSync(join(dir, 'nowhere.sqlite'), symlinkDest);
    expect(() => compactDatabase(source, symlinkDest)).toThrow();
    const tempDirs = readdirSync(dir).filter(name => name.startsWith('.sqlite-compact-'));
    expect(tempDirs).toEqual([]);
    expect(readFileSync(unrelated, 'utf8')).toBe('keep');
    compactDatabase(source, join(dir, 'ok.sqlite'));
    expect(readdirSync(dir).filter(name => name.startsWith('.sqlite-compact-'))).toEqual([]);
    expect(readFileSync(unrelated, 'utf8')).toBe('keep');
    expect(statSync(join(dir, 'ok.sqlite')).mode & 0o777).toBe(0o600);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const suffix of ['-wal','-shm','-journal']) test('compact не занимает служебный путь источника ' + suffix, () => {
  const dir = mkdtempSync(join(tmpdir(), 'compact-source-'));
  try {
    const source = join(dir, 'source.sqlite');
    const db = openDatabase(source);
    try {
      writeEvent(db,1,{type:'result',result:'Проверка'});
      db.run('PRAGMA journal_mode=DELETE');
    } finally { db.close(); }
    const sidecar = source + suffix;
    expect(existsSync(sidecar)).toBe(false);
    expect(() => compactDatabase(source, sidecar)).toThrow(/служебный путь/);
    expect(existsSync(sidecar)).toBe(false);
    writeFileSync(sidecar,'original');
    expect(() => compactDatabase(source, sidecar, {overwrite:true})).toThrow(/служебный путь/);
    expect(readFileSync(sidecar, 'utf8')).toBe('original');
  } finally { rmSync(dir, {recursive:true, force:true}); }
});
