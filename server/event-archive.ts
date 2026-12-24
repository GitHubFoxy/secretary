import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';

export const EVENT_ARCHIVE_VERSION = 1;
export const EVENT_BLOCK_BYTES = 128 * 1024;
export const EVENT_MAX_BYTES = 8 * 1024 * 1024;
export const EVENT_CACHE_BYTES = 4 * 1024 * 1024;
export const EVENT_ZSTD_LEVEL = 3;

export type EventRow = { rowid: number; session_id: number; time: string; json: string };
export type EventRowOptions = {
  afterRowid?: number;
  beforeRowid?: number;
  order?: 'asc' | 'desc';
  limit?: number;
  excludeSummaryPilot?: boolean;
};
export type ArchiveEventsOptions = {
  sessions?: readonly number[];
  sessionId?: number;
  keepRecent?: number;
  beforeRowid?: number;
  beforeTime?: string;
  maxEventBytes?: number;
  blockBytes?: number;
  zstdLevel?: number;
};
export type ArchiveEventsSummary = {
  sessions: number;
  events: number;
  bytes: number;
  blocks: number;
  compressedBytes: number;
};
export type RestoreEventsOptions = {
  sessions?: readonly number[];
  sessionId?: number;
  verify?: boolean;
};
export type RestoreEventsSummary = { sessions: number; events: number; bytes: number };
export type ArchiveStatus = {
  blocks: number;
  events: number;
  jsonBytes: number;
  compressedBytes: number;
  liveEvents: number;
  sessions: number;
};

const BATCH = 64;
const tables = ['event_archive_blocks', 'event_archive_index', 'event_archive_meta'] as const;
const cache = new WeakMap<Database, { entries: Map<number, CachedBlock>; bytes: number }>();
type CachedBlock = { raw: Buffer; sessionId: number };

function hash(data: Uint8Array) {
  return createHash('sha256').update(data).digest('hex');
}

function tableExists(db: Database, name: string) {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

export function hasEventArchive(db: Database) {
  const rows = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('event_archive_blocks','event_archive_index','event_archive_meta')").all() as { name: string }[];
  return rows.length === tables.length;
}

function ensureArchiveSchema(db: Database, blockBytes = EVENT_BLOCK_BYTES, level = EVENT_ZSTD_LEVEL) {
  db.run(`CREATE TABLE IF NOT EXISTS event_archive_blocks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL,
    first_rowid INTEGER NOT NULL,
    last_rowid INTEGER NOT NULL,
    event_count INTEGER NOT NULL,
    raw_size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    compressed_sha256 TEXT NOT NULL,
    data BLOB NOT NULL,
    created_at TEXT NOT NULL
  )`);
  upgradeEventArchiveSchema(db);
  db.run('CREATE INDEX IF NOT EXISTS event_archive_blocks_session ON event_archive_blocks(session_id, id)');
  db.run(`CREATE TABLE IF NOT EXISTS event_archive_index (
    event_rowid INTEGER PRIMARY KEY,
    session_id INTEGER NOT NULL,
    time TEXT NOT NULL,
    block_id INTEGER NOT NULL,
    offset INTEGER NOT NULL,
    length INTEGER NOT NULL,
    summary_pilot INTEGER NOT NULL DEFAULT 0,
    has_call_id INTEGER NOT NULL DEFAULT 0
  )`);
  db.run('CREATE INDEX IF NOT EXISTS event_archive_session_rowid ON event_archive_index(session_id, event_rowid)');
  db.run('CREATE INDEX IF NOT EXISTS event_archive_block_offset ON event_archive_index(block_id, offset)');
  db.run('CREATE TABLE IF NOT EXISTS event_archive_meta (name TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.run("INSERT OR IGNORE INTO event_archive_meta(name, value) VALUES ('version', ?)", [String(EVENT_ARCHIVE_VERSION)]);
  db.run("INSERT OR IGNORE INTO event_archive_meta(name, value) VALUES ('block_bytes', ?)", [String(blockBytes)]);
  db.run("INSERT OR IGNORE INTO event_archive_meta(name, value) VALUES ('zstd_level', ?)", [String(level)]);
  refreshChatRepliesView(db);
}

export function upgradeEventArchiveSchema(db: Database) {
  if (!tableExists(db, 'event_archive_blocks')) return;
  const columns = db.query('PRAGMA table_info(event_archive_blocks)').all() as { name: string }[];
  if (!columns.some(column => column.name === 'compressed_sha256'))
    db.run("ALTER TABLE event_archive_blocks ADD COLUMN compressed_sha256 TEXT NOT NULL DEFAULT ''");
}

export function refreshChatRepliesView(db: Database) {
  if (!tableExists(db, 'secretary_replies') || !tableExists(db, 'events')) return;
  const archived = hasEventArchive(db) ? `
    AND NOT EXISTS (
      SELECT 1 FROM event_archive_index a WHERE a.event_rowid = r.cursor
        AND a.session_id = r.session_id AND a.has_call_id = 1
    )` : '';
  db.run('DROP VIEW IF EXISTS temp.chat_replies');
  db.run(`CREATE TEMP VIEW chat_replies AS
    SELECT r.* FROM secretary_replies r WHERE NOT EXISTS (
      SELECT 1 FROM call_turns c WHERE c.session_id = r.session_id AND c.event_id = r.cursor
    ) AND NOT EXISTS (
      SELECT 1 FROM events e WHERE e.rowid = r.cursor AND e.session_id = r.session_id
        AND json_extract(e.json, '$.callId') IS NOT NULL
    )${archived}`);
}

function cacheFor(db: Database) {
  let entry = cache.get(db);
  if (!entry) {
    entry = { entries: new Map(), bytes: 0 };
    cache.set(db, entry);
  }
  return entry;
}

export function invalidateEventCache(db: Database) {
  const entry = cache.get(db);
  if (!entry) return;
  entry.entries.clear();
  entry.bytes = 0;
}

function loadBlock(db: Database, id: number) {
  const entry = cacheFor(db);
  const cached = entry.entries.get(id);
  if (cached) {
    entry.entries.delete(id);
    entry.entries.set(id, cached);
    return cached;
  }
  const row = db.query<{ session_id: number; raw_size: number; sha256: string; compressed_sha256: string; data: Uint8Array }, [number]>(
    'SELECT session_id, raw_size, sha256, compressed_sha256, data FROM event_archive_blocks WHERE id = ?'
  ).get(id);
  if (!row) throw new Error('В архиве событий отсутствует блок ' + id);
  const compressed = Buffer.from(row.data);
  const compressedHash = hash(compressed);
  if (row.compressed_sha256 && compressedHash !== row.compressed_sha256)
    throw new Error('Повреждён архив событий: блок ' + id);
  let raw: Buffer;
  try {
    raw = Buffer.from(Bun.zstdDecompressSync(compressed));
  } catch {
    throw new Error('Повреждён архив событий: блок ' + id);
  }
  if (raw.length !== row.raw_size || hash(raw) !== row.sha256)
    throw new Error('Повреждён архив событий: блок ' + id);
  if (!row.compressed_sha256) try {
    db.run('UPDATE event_archive_blocks SET compressed_sha256 = ? WHERE id = ? AND compressed_sha256 = ?', [compressedHash, id, '']);
  } catch {} // Legacy archive opened read-only: still verify raw bytes below.
  const block = { raw, sessionId: row.session_id };
  if (raw.length <= EVENT_CACHE_BYTES) {
    entry.entries.set(id, block);
    entry.bytes += raw.length;
    while (entry.bytes > EVENT_CACHE_BYTES) {
      const first = entry.entries.keys().next().value as number | undefined;
      if (first === undefined) break;
      const removed = entry.entries.get(first)!;
      entry.entries.delete(first);
      entry.bytes -= removed.raw.length;
    }
  }
  return block;
}

type IndexMeta = { event_rowid: number; session_id: number; time: string; block_id: number; offset: number; length: number; summary_pilot: number };

function decodeIndexed(db: Database, row: IndexMeta) {
  const block = loadBlock(db, row.block_id);
  if (block.sessionId !== row.session_id) throw new Error('Архив событий смешивает сессии');
  if (row.offset < 0 || row.length < 0 || row.offset + row.length > block.raw.length)
    throw new Error('Повреждён индекс архива событий');
  return block.raw.subarray(row.offset, row.offset + row.length).toString('utf8');
}

type LiveMeta = { rowid: number; session_id: number; time: string };
type Stream = {
  order: 'asc' | 'desc';
  cursor: number;
  done: boolean;
  buffer: (LiveMeta | IndexMeta)[];
  pos: number;
};

function makeStream(order: 'asc' | 'desc', after?: number, before?: number): Stream {
  return {
    order,
    cursor: order === 'asc' ? (after ?? Number.MIN_SAFE_INTEGER) : (before ?? Number.MAX_SAFE_INTEGER),
    done: false,
    buffer: [],
    pos: 0,
  };
}

function refill(db: Database, stream: Stream, sessionId: number, archive: boolean, options: EventRowOptions) {
  stream.buffer = [];
  stream.pos = 0;
  if (stream.done) return;
  const order = stream.order === 'asc' ? 'ASC' : 'DESC';
  const op = stream.order === 'asc' ? '>' : '<';
  const limit = Math.max(1, Math.min(BATCH, options.limit ?? BATCH));
  if (!archive) {
    let sql = `SELECT rowid, session_id, time FROM events WHERE session_id = ? AND rowid ${op} ?`;
    const params: (number | string)[] = [sessionId, stream.cursor];
    if (stream.order === 'asc' && options.beforeRowid !== undefined) { sql += ' AND rowid < ?'; params.push(options.beforeRowid); }
    if (stream.order === 'desc' && options.afterRowid !== undefined) { sql += ' AND rowid > ?'; params.push(options.afterRowid); }
    if (options.excludeSummaryPilot) sql += " AND json_extract(json, '$.summaryPilot') IS NOT 1";
    sql += ` ORDER BY rowid ${order} LIMIT ?`;
    params.push(limit);
    const rows = db.query(sql).all(...params) as LiveMeta[];
    stream.buffer = rows;
    if (rows.length) stream.cursor = rows[rows.length - 1].rowid;
    if (rows.length < limit) stream.done = true;
  } else {
    let sql = `SELECT event_rowid, session_id, time, block_id, offset, length, summary_pilot FROM event_archive_index
      WHERE session_id = ? AND event_rowid ${op} ?`;
    const params: (number | string)[] = [sessionId, stream.cursor];
    if (stream.order === 'asc' && options.beforeRowid !== undefined) { sql += ' AND event_rowid < ?'; params.push(options.beforeRowid); }
    if (stream.order === 'desc' && options.afterRowid !== undefined) { sql += ' AND event_rowid > ?'; params.push(options.afterRowid); }
    if (options.excludeSummaryPilot) sql += ' AND summary_pilot = 0';
    sql += ` ORDER BY event_rowid ${order} LIMIT ?`;
    params.push(limit);
    const rows = db.query(sql).all(...params) as IndexMeta[];
    stream.buffer = rows;
    if (rows.length) stream.cursor = rows[rows.length - 1].event_rowid;
    if (rows.length < limit) stream.done = true;
  }
}

function peek(db: Database, stream: Stream, sessionId: number, archive: boolean, options: EventRowOptions) {
  if (stream.pos >= stream.buffer.length && !stream.done) refill(db, stream, sessionId, archive, options);
  return stream.pos < stream.buffer.length ? stream.buffer[stream.pos] : undefined;
}

export function* eventRows(db: Database, sessionId: number, options: EventRowOptions = {}): Generator<EventRow> {
  const order = options.order ?? 'asc';
  if (!Number.isSafeInteger(sessionId)) throw new Error('Некорректная сессия');
  if (options.limit !== undefined && options.limit <= 0) return;
  const archived = hasEventArchive(db);
  const live = makeStream(order, options.afterRowid, options.beforeRowid);
  const archive = makeStream(order, options.afterRowid, options.beforeRowid);
  const liveJson = db.query<{ json: string }, [number]>('SELECT json FROM events WHERE rowid = ?');
  let count = 0;
  while (options.limit === undefined || count < options.limit) {
    const l = peek(db, live, sessionId, false, options) as LiveMeta | undefined;
    const a = archived ? peek(db, archive, sessionId, true, options) as IndexMeta | undefined : undefined;
    if (!l && !a) return;
    const liveRowid = l?.rowid;
    const archiveRowid = a?.event_rowid;
    if (liveRowid !== undefined && archiveRowid !== undefined && liveRowid === archiveRowid)
      throw new Error('Событие ' + liveRowid + ' одновременно находится в events и архиве');
    const takeLive = l && (a === undefined || (order === 'asc' ? liveRowid! < archiveRowid! : liveRowid! > archiveRowid!));
    if (takeLive) {
      live.pos++;
      const json = liveJson.get(l!.rowid)?.json;
      if (json === undefined) continue;
      count++;
      yield { rowid: l!.rowid, session_id: l!.session_id, time: l!.time, json };
    } else {
      archive.pos++;
      if (a!.summary_pilot && options.excludeSummaryPilot) continue;
      const json = decodeIndexed(db, a!);
      count++;
      yield { rowid: a!.event_rowid, session_id: a!.session_id, time: a!.time, json };
    }
  }
}

export function eventById(db: Database, rowid: number): EventRow | null {
  if (!Number.isSafeInteger(rowid)) return null;
  const live = db.query<{ session_id: number; time: string; json: string }, [number]>(
    'SELECT session_id, time, json FROM events WHERE rowid = ?'
  ).get(rowid);
  if (live) return { rowid, ...live };
  if (!hasEventArchive(db)) return null;
  const archived = db.query<IndexMeta, [number]>(
    'SELECT event_rowid, session_id, time, block_id, offset, length, summary_pilot FROM event_archive_index WHERE event_rowid = ?'
  ).get(rowid);
  if (!archived) return null;
  return { rowid, session_id: archived.session_id, time: archived.time, json: decodeIndexed(db, archived) };
}

export function eventTime(db: Database, rowid: number): string | null {
  if (!Number.isSafeInteger(rowid)) return null;
  const live = db.query<{ time: string }, [number]>('SELECT time FROM events WHERE rowid = ?').get(rowid);
  if (live) return live.time;
  if (!hasEventArchive(db)) return null;
  return (db.query<{ time: string }, [number]>('SELECT time FROM event_archive_index WHERE event_rowid = ?').get(rowid)?.time) ?? null;
}

export function maxEventRowid(db: Database, sessionId: number) {
  const live = (db.query<{ id: number }, [number]>('SELECT coalesce(max(rowid), 0) AS id FROM events WHERE session_id = ?').get(sessionId))!.id;
  if (!hasEventArchive(db)) return live;
  const archived = (db.query<{ id: number }, [number]>(
    'SELECT coalesce(max(event_rowid), 0) AS id FROM event_archive_index WHERE session_id = ?'
  ).get(sessionId))!.id;
  return Math.max(live, archived);
}

export function hasSessionEvents(db: Database, sessionId: number) {
  if (db.query('SELECT 1 FROM events WHERE session_id = ? LIMIT 1').get(sessionId)) return true;
  if (!hasEventArchive(db)) return false;
  return !!db.query('SELECT 1 FROM event_archive_index WHERE session_id = ? LIMIT 1').get(sessionId);
}

export function eventSessionIds(db: Database) {
  const ids = new Set<number>();
  for (const row of db.query('SELECT DISTINCT session_id FROM events').all() as { session_id: number }[]) ids.add(row.session_id);
  if (hasEventArchive(db))
    for (const row of db.query('SELECT DISTINCT session_id FROM event_archive_index').all() as { session_id: number }[]) ids.add(row.session_id);
  return [...ids].sort((a, b) => a - b);
}

function dropEventTriggers(db: Database, kind: 'DELETE' | 'INSERT') {
  const pattern = new RegExp('\\b' + kind + '\\s+ON\\s+events\\b', 'i');
  const triggers = db.query("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'events'").all() as { name: string; sql: string }[];
  const saved = triggers.filter(trigger => pattern.test(trigger.sql ?? ''));
  for (const trigger of saved) db.run('DROP TRIGGER "' + trigger.name.replace(/"/g, '""') + '"');
  return saved;
}

function restoreEventTriggers(db: Database, triggers: { name: string; sql: string }[]) {
  for (const trigger of triggers) if (trigger.sql) db.run(trigger.sql);
}

function bumpDeletedMax(db: Database, rowid: number) {
  if (!tableExists(db, 'deleted_event_max')) return;
  db.run('UPDATE deleted_event_max SET id = CASE WHEN id < ? THEN ? ELSE id END WHERE singleton = 1', [rowid, rowid]);
}

export function deleteArchivedEvents(db: Database, sessionId: number) {
  if (!hasEventArchive(db)) return { events: 0, blocks: 0 };
  const max = (db.query<{ id: number }, [number]>(
    'SELECT coalesce(max(event_rowid), 0) AS id FROM event_archive_index WHERE session_id = ?'
  ).get(sessionId))!.id;
  const events = (db.query<{ n: number }, [number]>(
    'SELECT count(*) AS n FROM event_archive_index WHERE session_id = ?'
  ).get(sessionId))!.n;
  if (!events) return { events: 0, blocks: 0 };
  if (tableExists(db, 'message_search'))
    db.run('DELETE FROM message_search WHERE rowid IN (SELECT event_rowid FROM event_archive_index WHERE session_id = ?)', [sessionId]);
  if (tableExists(db, 'secretary_replies'))
    db.run('DELETE FROM secretary_replies WHERE cursor IN (SELECT event_rowid FROM event_archive_index WHERE session_id = ?)', [sessionId]);
  if (tableExists(db, 'confirmed_replies'))
    db.run('DELETE FROM confirmed_replies WHERE cursor IN (SELECT event_rowid FROM event_archive_index WHERE session_id = ?)', [sessionId]);
  bumpDeletedMax(db, max);
  db.run('DELETE FROM event_archive_index WHERE session_id = ?', [sessionId]);
  const blocks = db.run('DELETE FROM event_archive_blocks WHERE session_id = ?', [sessionId]).changes;
  invalidateEventCache(db);
  return { events, blocks };
}

export function archiveEvents(db: Database, options: ArchiveEventsOptions = {}): ArchiveEventsSummary {
  const blockBytes = options.blockBytes ?? EVENT_BLOCK_BYTES;
  const zstdLevel = options.zstdLevel ?? EVENT_ZSTD_LEVEL;
  const maxEventBytes = options.maxEventBytes ?? EVENT_MAX_BYTES;
  const keepRecent = options.keepRecent ?? 0;
  if (!Number.isSafeInteger(blockBytes) || blockBytes < 1024 || blockBytes > 16 * 1024 * 1024) throw new Error('Некорректный размер блока');
  if (!Number.isSafeInteger(maxEventBytes) || maxEventBytes < blockBytes || maxEventBytes > 64 * 1024 * 1024) throw new Error('Некорректный предел события');
  if (!Number.isInteger(zstdLevel) || zstdLevel < 1 || zstdLevel > 22) throw new Error('Некорректный уровень zstd');
  if (!Number.isSafeInteger(keepRecent) || keepRecent < 0) throw new Error('Некорректное число свежих событий');
  if (options.beforeRowid !== undefined && !Number.isSafeInteger(options.beforeRowid)) throw new Error('Некорректный курсор');

  const requested = options.sessions ?? (options.sessionId !== undefined ? [options.sessionId] : undefined);
  if (requested && requested.some(id => !Number.isSafeInteger(id))) throw new Error('Некорректная сессия');
  const sessionIds = requested
    ? [...new Set(requested)]
    : (db.query('SELECT DISTINCT session_id AS id FROM events ORDER BY session_id').all() as { id: number }[]).map(row => row.id);

  ensureArchiveSchema(db, blockBytes, zstdLevel);
  const summary: ArchiveEventsSummary = { sessions: 0, events: 0, bytes: 0, blocks: 0, compressedBytes: 0 };
  let searchVersion: number | null = null;
  if (tableExists(db, 'search_projection'))
    searchVersion = (db.query('SELECT version FROM search_projection').get() as { version: number } | null)?.version ?? null;

  for (const sessionId of sessionIds) {
    const result = db.transaction(() => {
      let keepCutoff: number | undefined;
      if (keepRecent > 0) {
        const keep = db.query<{ rowid: number }, [number, number]>(
          'SELECT rowid FROM events WHERE session_id = ? ORDER BY rowid DESC LIMIT 1 OFFSET ?'
        ).get(sessionId, keepRecent);
        if (!keep) return null;
        keepCutoff = keep.rowid;
      }
      let sql = 'SELECT rowid, time, CAST(json AS BLOB) AS raw FROM events WHERE session_id = ?';
      const params: (number | string)[] = [sessionId];
      if (keepCutoff !== undefined) { sql += ' AND rowid <= ?'; params.push(keepCutoff); }
      if (options.beforeRowid !== undefined) { sql += ' AND rowid <= ?'; params.push(options.beforeRowid); }
      if (options.beforeTime !== undefined) { sql += ' AND time < ?'; params.push(options.beforeTime); }
      sql += ' ORDER BY rowid';
      const rows = db.prepare<{ rowid: number; time: string; raw: Uint8Array }, (number | string)[]>(sql);

      const insertBlock = db.prepare(`INSERT INTO event_archive_blocks
        (session_id, first_rowid, last_rowid, event_count, raw_size, sha256, compressed_sha256, data, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const insertIndex = db.prepare(`INSERT INTO event_archive_index
        (event_rowid, session_id, time, block_id, offset, length, summary_pilot, has_call_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);

      type Pending = { rowid: number; time: string; offset: number; length: number; summary: number; call: number };
      let pending: Pending[] = [];
      let chunks: Buffer[] = [];
      let rawSize = 0;
      let events = 0;
      let bytes = 0;
      let blocks = 0;
      let compressedBytes = 0;
      let maxRowid = 0;

      const flush = () => {
        if (!pending.length) return;
        const raw = Buffer.concat(chunks, rawSize);
        const compressed = Buffer.from(Bun.zstdCompressSync(raw, { level: zstdLevel }));
        const restored = Buffer.from(Bun.zstdDecompressSync(compressed));
        if (restored.length !== raw.length || !restored.equals(raw))
          throw new Error('Ошибка проверки сжатого блока событий');
        const first = pending[0].rowid;
        const last = pending[pending.length - 1].rowid;
        const inserted = insertBlock.run(sessionId, first, last, pending.length, raw.length, hash(raw), hash(compressed), compressed, new Date().toISOString());
        const blockId = Number(inserted.lastInsertRowid);
        for (const item of pending)
          insertIndex.run(item.rowid, sessionId, item.time, blockId, item.offset, item.length, item.summary, item.call);
        blocks++;
        compressedBytes += compressed.length;
        pending = [];
        chunks = [];
        rawSize = 0;
      };

      for (const row of rows.iterate(...params)) {
        if (!row || !row.raw) continue;
        if (row.raw.byteLength > maxEventBytes) continue;
        let parsed: any;
        try { parsed = JSON.parse(Buffer.from(row.raw).toString('utf8')); } catch { continue; }
        const bytesRow = Buffer.from(row.raw);
        if (pending.length && rawSize + bytesRow.length > blockBytes) flush();
        const summary = parsed && (parsed.summaryPilot === 1 || parsed.summaryPilot === true) ? 1 : 0;
        const call = parsed && typeof parsed === 'object' && parsed.callId !== undefined && parsed.callId !== null ? 1 : 0;
        pending.push({ rowid: row.rowid, time: row.time, offset: rawSize, length: bytesRow.length, summary, call });
        chunks.push(bytesRow);
        rawSize += bytesRow.length;
        events++;
        bytes += bytesRow.length;
        if (row.rowid > maxRowid) maxRowid = row.rowid;
        if (rawSize >= blockBytes) flush();
      }
      flush();
      if (!events) return null;

      const saved = dropEventTriggers(db, 'DELETE');
      const deleted = db.query(`DELETE FROM events WHERE session_id = ?
        AND EXISTS (SELECT 1 FROM event_archive_index a WHERE a.event_rowid = events.rowid AND a.session_id = ?)`).run(sessionId, sessionId).changes;
      restoreEventTriggers(db, saved);
      if (deleted !== events) throw new Error('Не совпало число перенесённых событий');
      bumpDeletedMax(db, maxRowid);
      db.run("INSERT INTO event_archive_meta(name, value) VALUES ('updated_at', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value", [new Date().toISOString()]);
      if (searchVersion !== null)
        db.run("INSERT INTO event_archive_meta(name, value) VALUES ('search_projection', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value", [String(searchVersion)]);
      return { events, bytes, blocks, compressedBytes };
    })();
    if (!result) continue;
    invalidateEventCache(db);
    summary.sessions++;
    summary.events += result.events;
    summary.bytes += result.bytes;
    summary.blocks += result.blocks;
    summary.compressedBytes += result.compressedBytes;
  }
  return summary;
}

export function restoreArchivedEvents(db: Database, options: RestoreEventsOptions = {}): RestoreEventsSummary {
  if (!hasEventArchive(db)) return { sessions: 0, events: 0, bytes: 0 };
  const requested = options.sessions ?? (options.sessionId !== undefined ? [options.sessionId] : undefined);
  if (requested && requested.some(id => !Number.isSafeInteger(id))) throw new Error('Некорректная сессия');
  const archivedIds = (db.query('SELECT DISTINCT session_id AS id FROM event_archive_index ORDER BY session_id').all() as { id: number }[]).map(row => row.id);
  const sessionIds = requested ? [...new Set(requested)].filter(id => archivedIds.includes(id)) : archivedIds;
  const summary: RestoreEventsSummary = { sessions: 0, events: 0, bytes: 0 };
  const verify = options.verify ?? true;

  for (const sessionId of sessionIds) {
    const result = db.transaction(() => {
      if (db.query('SELECT 1 FROM events e JOIN event_archive_index a ON a.event_rowid = e.rowid WHERE a.session_id = ? LIMIT 1').get(sessionId))
        throw new Error('Событие уже существует в активной таблице');
      const blocks = db.query<{ id: number; session_id: number; event_count: number; raw_size: number; sha256: string }, [number]>(
        'SELECT id, session_id, event_count, raw_size, sha256 FROM event_archive_blocks WHERE session_id = ? ORDER BY id'
      ).all(sessionId);
      const saved = dropEventTriggers(db, 'INSERT');
      const insert = db.prepare('INSERT INTO events(rowid, session_id, json, time) VALUES (?, ?, CAST(? AS TEXT), ?)');
      let events = 0;
      let bytes = 0;
      for (const block of blocks) {
        if (block.session_id !== sessionId) throw new Error('Архив событий смешивает сессии');
        const loaded = loadBlock(db, block.id);
        if (loaded.sessionId !== sessionId) throw new Error('Архив событий смешивает сессии');
        const raw = loaded.raw;
        const indexRows = db.query<IndexMeta, [number]>(
          'SELECT event_rowid, session_id, time, block_id, offset, length, summary_pilot FROM event_archive_index WHERE block_id = ? ORDER BY offset'
        ).all(block.id);
        if (indexRows.length !== block.event_count || raw.length !== block.raw_size) throw new Error('Повреждён индекс архива событий');
        let offset = 0;
        for (const row of indexRows) {
          if (row.session_id !== sessionId || row.block_id !== block.id || row.offset !== offset || row.length < 0 || offset + row.length > raw.length)
            throw new Error('Повреждён индекс архива событий');
          insert.run(row.event_rowid, sessionId, raw.subarray(row.offset, row.offset + row.length), row.time);
          offset += row.length;
          events++;
          bytes += row.length;
        }
        if (offset !== raw.length) throw new Error('Повреждён индекс архива событий');
        if (verify) {
          const liveHash = createHash('sha256');
          let liveBytes = 0;
          let liveCount = 0;
          const liveRows = db.query<{ json: Uint8Array }, [number]>(
            'SELECT CAST(json AS BLOB) AS json FROM events WHERE rowid IN (SELECT event_rowid FROM event_archive_index WHERE block_id = ?) ORDER BY rowid'
          ).all(block.id);
          for (const live of liveRows) {
            const value = Buffer.from(live.json);
            liveHash.update(value);
            liveBytes += value.length;
            liveCount++;
          }
          if (liveCount !== indexRows.length || liveBytes !== raw.length || liveHash.digest('hex') !== block.sha256)
            throw new Error('Байты восстановленных событий не совпали');
        }
      }
      db.run('DELETE FROM event_archive_index WHERE session_id = ?', [sessionId]);
      db.run('DELETE FROM event_archive_blocks WHERE session_id = ?', [sessionId]);
      restoreEventTriggers(db, saved);
      return { events, bytes };
    })();
    invalidateEventCache(db);
    summary.sessions++;
    summary.events += result.events;
    summary.bytes += result.bytes;
  }
  return summary;
}

export function verifyEventArchive(db: Database) {
  if (!hasEventArchive(db)) return { blocks: 0, events: 0, bytes: 0, compressedBytes: 0 };
  const orphanIndex = db.query('SELECT 1 FROM event_archive_index a LEFT JOIN event_archive_blocks b ON b.id = a.block_id WHERE b.id IS NULL LIMIT 1').get();
  if (orphanIndex) throw new Error('Повреждён индекс архива событий');
  const mixed = db.query('SELECT 1 FROM event_archive_index a JOIN event_archive_blocks b ON b.id = a.block_id WHERE a.session_id <> b.session_id LIMIT 1').get();
  if (mixed) throw new Error('Архив событий смешивает сессии');
  const duplicate = db.query('SELECT 1 FROM event_archive_index a JOIN events e ON e.rowid = a.event_rowid LIMIT 1').get();
  if (duplicate) throw new Error('Событие одновременно находится в events и архиве');
  let events = 0;
  let bytes = 0;
  let compressedBytes = 0;
  const blocks = db.query<{ id: number; session_id: number; event_count: number; raw_size: number; sha256: string }, []>(
    'SELECT id, session_id, event_count, raw_size, sha256 FROM event_archive_blocks ORDER BY id'
  ).all();
  for (const block of blocks) {
    const raw = loadBlock(db, block.id).raw;
    if (raw.length !== block.raw_size || hash(raw) !== block.sha256) throw new Error('Повреждён архив событий: блок ' + block.id);
    compressedBytes += (db.query<{ n: number }, [number]>('SELECT length(data) AS n FROM event_archive_blocks WHERE id = ?').get(block.id))!.n;
    const rows = db.query<IndexMeta, [number]>(
      'SELECT event_rowid, session_id, time, block_id, offset, length, summary_pilot FROM event_archive_index WHERE block_id = ? ORDER BY offset'
    ).all(block.id);
    if (rows.length !== block.event_count) throw new Error('Повреждён индекс архива событий');
    let offset = 0;
    let first = Infinity;
    let last = -Infinity;
    for (const row of rows) {
      if (row.session_id !== block.session_id || row.block_id !== block.id || row.offset !== offset || row.length < 0 || offset + row.length > raw.length)
        throw new Error('Повреждён индекс архива событий');
      if (row.event_rowid < first) first = row.event_rowid;
      if (row.event_rowid > last) last = row.event_rowid;
      offset += row.length;
    }
    if (offset !== raw.length) throw new Error('Повреждён индекс архива событий');
    events += rows.length;
    bytes += raw.length;
  }
  return { blocks: blocks.length, events, bytes, compressedBytes };
}

export function eventArchiveStatus(db: Database): ArchiveStatus {
  const liveEvents = (db.query('SELECT count(*) AS n FROM events').get() as { n: number }).n;
  if (!hasEventArchive(db)) return { blocks: 0, events: 0, jsonBytes: 0, compressedBytes: 0, liveEvents, sessions: 0 };
  const archive = db.query<{ blocks: number; events: number; jsonBytes: number; compressedBytes: number; sessions: number }, []>(`
    SELECT (SELECT count(*) FROM event_archive_blocks) AS blocks,
      (SELECT count(*) FROM event_archive_index) AS events,
      (SELECT coalesce(sum(length), 0) FROM event_archive_index) AS jsonBytes,
      (SELECT coalesce(sum(length(data)), 0) FROM event_archive_blocks) AS compressedBytes,
      (SELECT count(DISTINCT session_id) FROM event_archive_index) AS sessions
  `).get()!;
  return { ...archive, liveEvents };
}
