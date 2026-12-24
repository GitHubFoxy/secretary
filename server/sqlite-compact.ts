import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { verifySqliteFile } from './backup-archive';

export type CompactOptions = { overwrite?: boolean; verifySqlite?: boolean };

function fingerprint(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    const digest = createHash('sha256');
    const update = (...values: unknown[]) => {
      for (const value of values) {
        if (value === null || value === undefined) digest.update('\0');
        else if (value instanceof Uint8Array) {
          digest.update(String(value.byteLength));
          digest.update(':');
          digest.update(value);
          digest.update(';');
        } else {
          const text = String(value);
          digest.update(String(Buffer.byteLength(text)));
          digest.update(':');
          digest.update(text);
          digest.update(';');
        }
      }
      digest.update('\n');
    };
    const tables = new Set((db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(row => row.name));
    let events = 0;
    for (const row of db.query('SELECT rowid, session_id, time, CAST(json AS BLOB) AS body FROM events ORDER BY rowid').iterate() as IterableIterator<any>) {
      update(row.rowid, row.session_id, row.time, row.body);
      events++;
    }
    let archiveRows = 0;
    let archiveBlocks = 0;
    if (tables.has('event_archive_index')) {
      for (const row of db.query('SELECT event_rowid, session_id, time, block_id, offset, length, summary_pilot, has_call_id FROM event_archive_index ORDER BY event_rowid').iterate() as IterableIterator<any>) {
        update(row.event_rowid, row.session_id, row.time, row.block_id, row.offset, row.length, row.summary_pilot, row.has_call_id);
        archiveRows++;
      }
    }
    if (tables.has('event_archive_blocks')) {
      for (const row of db.query('SELECT id, session_id, first_rowid, last_rowid, event_count, raw_size, sha256, data FROM event_archive_blocks ORDER BY id').iterate() as IterableIterator<any>) {
        update(row.id, row.session_id, row.first_rowid, row.last_rowid, row.event_count, row.raw_size, row.sha256, row.data);
        archiveBlocks++;
      }
    }
    let search = 0;
    if (tables.has('message_search')) {
      for (const row of db.query('SELECT rowid, text, session_id, time, event_id FROM message_search ORDER BY rowid').iterate() as IterableIterator<any>) {
        update(row.rowid, row.text, row.session_id, row.time, row.event_id);
        search++;
      }
    }
    let replies = 0;
    if (tables.has('secretary_replies')) {
      for (const row of db.query('SELECT cursor, session_id, seen FROM secretary_replies ORDER BY cursor').iterate() as IterableIterator<any>) {
        update(row.cursor, row.session_id, row.seen);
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
  if (resolve(source) === resolve(destination)) throw new Error('Пути источника и назначения совпадают');
  if (!options.overwrite && existsSync(destination)) throw new Error('Файл назначения уже существует');
  mkdirSync(dirname(resolve(destination)), { recursive: true, mode: 0o700 });
  const temp = `${destination}.tmp-${randomUUID()}`;
  const db = new Database(source, { readonly: true });
  try {
    db.run('PRAGMA busy_timeout = 5000');
    db.query('VACUUM INTO ?').run(temp);
  } catch (error) {
    db.close();
    try { unlinkSync(temp); } catch {}
    throw error;
  }
  db.close();
  try {
    if (options.verifySqlite !== false) verifySqliteFile(temp);
    const before = fingerprint(source);
    const after = fingerprint(temp);
    if (JSON.stringify(before) !== JSON.stringify(after))
      throw new Error('Компактная копия не совпала с исходной базой по идентификаторам и данным');
    chmodSync(temp, 0o600);
    const fd = openSync(temp, 'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    if (options.overwrite) renameSync(temp, destination);
    else {
      linkSync(temp, destination);
      unlinkSync(temp);
    }
    return { sourceSize: Bun.file(source).size, destinationSize: Bun.file(destination).size, ...before };
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    throw error;
  }
}
