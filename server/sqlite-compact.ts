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
    for (const row of db.query('SELECT rowid, session_id, time, CAST(json AS BLOB) AS body FROM events ORDER BY rowid').iterate() as IterableIterator<any>) {
      blobRow(String(row.rowid) + ';' + String(row.session_id) + ';' + String(row.time) + ';', Buffer.from(row.body));
      events++;
    }
    let archiveRows = 0;
    let archiveBlocks = 0;
    if (tables.has('event_archive_index')) {
      for (const item of db.query('SELECT event_rowid, session_id, time, block_id, offset, length, summary_pilot, has_call_id FROM event_archive_index ORDER BY event_rowid').iterate() as IterableIterator<any>) {
        row(item.event_rowid, item.session_id, item.time, item.block_id, item.offset, item.length, item.summary_pilot, item.has_call_id);
        archiveRows++;
      }
    }
    if (tables.has('event_archive_blocks')) {
      for (const item of db.query('SELECT id, session_id, first_rowid, last_rowid, event_count, raw_size, sha256, data FROM event_archive_blocks ORDER BY id').iterate() as IterableIterator<any>) {
        blobRow(String(item.id) + ';' + String(item.session_id) + ';' + String(item.first_rowid) + ';' + String(item.last_rowid) + ';' + String(item.event_count) + ';' + String(item.raw_size) + ';' + String(item.sha256) + ';', Buffer.from(item.data));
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
