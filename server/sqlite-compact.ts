import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, renameSync, linkSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { verifySqliteFile } from './backup-archive';
import {
  assertNoDestinationSidecars, canonicalDestination, canonicalRegularSource, createPrivateTempDir, fsyncDirectory, fsyncFile,
  removeEmptyOwnSidecars, removeOwnTempDir,
} from './sqlite-files';

export type CompactOptions = { overwrite?: boolean; verifySqlite?: boolean };

function fingerprint(path: string) {
  const db = new Database(canonicalRegularSource(path), { readonly: true });
  try {
    const digest = createHash('sha256');
    const row = (...values: unknown[]) => {
      let line = '';
      for (const value of values) {
        if (value === null || value === undefined) line += '-1:;';
        else {
          const text = String(value);
          line += text.length + ':' + text + ';';
        }
      }
      digest.update(line);
      digest.update('\n');
    };
    const blobRow = (prefix: string, body: Uint8Array) => {
      digest.update(prefix + body.byteLength + ':');
      digest.update(body);
      digest.update('\n');
    };
    const tables = new Set((db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(item => item.name));
    let events = 0;
    for (const item of db.query('SELECT rowid, session_id, time, CAST(json AS BLOB) AS body FROM events ORDER BY rowid').iterate() as IterableIterator<any>) {
      blobRow(String(item.rowid) + ';' + String(item.session_id) + ';' + String(item.time) + ';', Buffer.from(item.body));
      events++;
    }
    let archiveRows = 0;
    let archiveBlocks = 0;
    if (tables.has('event_archive_meta')) {
      for (const item of db.query('SELECT name, value FROM event_archive_meta ORDER BY name').iterate() as IterableIterator<any>)
        row(item.name, item.value);
    }
    if (tables.has('event_archive_index')) {
      for (const item of db.query('SELECT event_rowid, session_id, time, block_id, offset, length, summary_pilot, has_call_id, event_type FROM event_archive_index ORDER BY event_rowid').iterate() as IterableIterator<any>) {
        row(item.event_rowid, item.session_id, item.time, item.block_id, item.offset, item.length, item.summary_pilot, item.has_call_id, item.event_type);
        archiveRows++;
      }
    }
    if (tables.has('event_archive_blocks')) {
      for (const item of db.query('SELECT id, session_id, first_rowid, last_rowid, event_count, raw_size, sha256, compressed_sha256, data FROM event_archive_blocks ORDER BY id').iterate() as IterableIterator<any>) {
        blobRow(String(item.id) + ';' + String(item.session_id) + ';' + String(item.first_rowid) + ';' + String(item.last_rowid) + ';' + String(item.event_count) + ';' + String(item.raw_size) + ';' + String(item.sha256) + ';' + String(item.compressed_sha256) + ';', Buffer.from(item.data));
        archiveBlocks++;
      }
    }
    let search = 0;
    if (tables.has('message_search')) {
      for (const item of db.query('SELECT rowid, text, session_id, time, event_id FROM message_search ORDER BY rowid').iterate() as IterableIterator<any>) {
        row(item.rowid, item.text, item.session_id, item.time, item.event_id);
        search++;
      }
    }
    let replies = 0;
    if (tables.has('secretary_replies')) {
      for (const item of db.query('SELECT cursor, session_id, seen FROM secretary_replies ORDER BY cursor').iterate() as IterableIterator<any>) {
        row(item.cursor, item.session_id, item.seen);
        replies++;
      }
    }
    return { digest: digest.digest('hex'), events, archiveRows, archiveBlocks, search, replies };
  } finally {
    db.close();
  }
}

export function compactDatabase(source: string, destination: string, options: CompactOptions = {}) {
  if (!existsSync(source)) throw new Error('База данных не найдена');
  const canonicalSource = canonicalRegularSource(source);
  const { parentReal, destPath } = canonicalDestination(canonicalSource, destination);
  assertNoDestinationSidecars(destPath);
  if (!options.overwrite && existsSync(destPath)) throw new Error('Файл назначения уже существует');
  const tempDir = createPrivateTempDir(parentReal, '.sqlite-compact-');
  const tempPath = join(tempDir, 'database.sqlite');
  let cleanup = true;
  try {
    const oldUmask = process.umask(0o077);
    try {
      const db = new Database(canonicalSource, { readonly: true });
      try {
        db.run('PRAGMA busy_timeout = 5000');
        db.query('VACUUM INTO ?').run(tempPath);
      } finally {
        db.close();
      }
      if (!existsSync(tempPath)) throw new Error('VACUUM INTO не создал файл');
      chmodSync(tempPath, 0o600);
      const normalize = new Database(canonicalRegularSource(tempPath));
      try {
        const mode = normalize.query('PRAGMA journal_mode = DELETE').get() as { journal_mode?: string } | null;
        if (mode?.journal_mode && mode.journal_mode.toLowerCase() === 'wal') normalize.run('PRAGMA wal_checkpoint(TRUNCATE)');
      } finally {
        normalize.close();
      }
      removeEmptyOwnSidecars(tempPath);
      chmodSync(tempPath, 0o600);
      if (options.verifySqlite !== false) {
        verifySqliteFile(tempPath);
        removeEmptyOwnSidecars(tempPath);
        chmodSync(tempPath, 0o600);
      }
      const before = fingerprint(canonicalSource);
      const after = fingerprint(tempPath);
      removeEmptyOwnSidecars(tempPath);
      if (JSON.stringify(before) !== JSON.stringify(after))
        throw new Error('Компактная копия не совпала с исходной базой по идентификаторам и данным');
      fsyncFile(tempPath);
      assertNoDestinationSidecars(destPath);
      if (!options.overwrite && existsSync(destPath)) throw new Error('Файл назначения уже существует');
      if (existsSync(destPath)) {
        const target = lstatSync(destPath);
        if (target.isSymbolicLink() || !target.isFile()) throw new Error('Назначение должно быть обычным файлом');
        const src = statSync(canonicalSource);
        if (target.dev === src.dev && target.ino === src.ino) throw new Error('Назначение совпадает с источником (алиас)');
      }
      if (options.overwrite) renameSync(tempPath, destPath);
      else linkSync(tempPath, destPath);
      removeOwnTempDir(tempDir);
      cleanup = false;
      fsyncDirectory(parentReal);
      return { sourceSize: statSync(canonicalSource).size, destinationSize: statSync(destPath).size, ...before };
    } finally {
      process.umask(oldUmask);
    }
  } finally {
    if (cleanup) removeOwnTempDir(tempDir);
  }
}
