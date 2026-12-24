import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { indexMissingCandidateEvents } from './search';

export const EVENT_ARCHIVE_VERSION = 2;
export const EVENT_BLOCK_BYTES = 128 * 1024;
export const EVENT_MAX_BYTES = 8 * 1024 * 1024;
export const EVENT_CACHE_BYTES = 4 * 1024 * 1024;
export const EVENT_ZSTD_LEVEL = 3;

const BLOCK_MAGIC = Buffer.from('SEVBLK02');
const BLOCK_HEADER_BYTES = 16;

export type EventRow = { rowid: number; session_id: number; time: string; json: string };
export type EventRowOptions = {
  afterRowid?: number;
  beforeRowid?: number;
  order?: 'asc' | 'desc';
  limit?: number;
  excludeSummaryPilot?: boolean;
  types?: readonly string[];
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

type ParsedEntry = {
  rowid: number;
  session_id: number;
  time: string;
  offset: number;
  length: number;
  summary_pilot: number;
  has_call_id: number;
  event_type: string | null;
};
type ParsedBlock = {
  sessionId: number;
  firstRowid: number;
  lastRowid: number;
  count: number;
  payload: Buffer;
  rawSize: number;
  entries: ParsedEntry[];
  byRowid: Map<number, ParsedEntry>;
};
type BlockRow = {
  id: number;
  session_id: number;
  first_rowid: number;
  last_rowid: number;
  event_count: number;
  raw_size: number;
  sha256: string;
  compressed_sha256: string;
};
export type IndexMeta = {
  event_rowid: number;
  session_id: number;
  time: string;
  block_id: number;
  offset: number;
  length: number;
  summary_pilot: number;
  has_call_id: number;
  event_type: string | null;
};

const BATCH = 64;
const archiveTables = ['event_archive_blocks', 'event_archive_index', 'event_archive_meta'] as const;
type ArchiveCache = { entries: Map<number, ParsedBlock>; bytes: number; token: string; validated: Set<number> };
type ReadCache = { journal: Map<number, any>; origin: Map<number, any>; token: string };
const cache = new WeakMap<Database, ArchiveCache>();
const readCaches = new WeakMap<Database, ReadCache>();
const parsedRows = new WeakMap<object, any>();

function hash(data: Uint8Array) {
  return createHash('sha256').update(data).digest('hex');
}

function tableExists(db: Database, name: string) {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function assertArchiveMeta(db: Database) {
  if (!tableExists(db, 'event_archive_meta')) throw new Error('Неполная схема архива событий: нет метаданных');
  const rows = db.query('SELECT name, value FROM event_archive_meta').all() as { name: string; value: string }[];
  const meta = new Map(rows.map(row => [row.name, row.value]));
  if (meta.get('version') !== String(EVENT_ARCHIVE_VERSION))
    throw new Error('Неподдерживаемая или повреждённая версия архива событий');
  const blockBytes = Number(meta.get('block_bytes'));
  const level = Number(meta.get('zstd_level'));
  if (!Number.isSafeInteger(blockBytes) || blockBytes <= 0 || !Number.isInteger(level) || level < 1 || level > 22)
    throw new Error('Повреждены метаданные архива событий');
}

export function hasEventArchive(db: Database) {
  const rows = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('event_archive_blocks','event_archive_index','event_archive_meta')").all() as { name: string }[];
  if (!rows.length) return false;
  if (rows.length !== archiveTables.length) throw new Error('Неполная схема архива событий');
  assertArchiveMeta(db);
  return true;
}

export function upgradeEventArchiveSchema(db: Database) {
  if (tableExists(db, 'event_archive_blocks')) {
    const columns = db.query('PRAGMA table_info(event_archive_blocks)').all() as { name: string }[];
    if (!columns.some(column => column.name === 'compressed_sha256'))
      db.run("ALTER TABLE event_archive_blocks ADD COLUMN compressed_sha256 TEXT NOT NULL DEFAULT ''");
  }
  if (tableExists(db, 'event_archive_index')) {
    const columns = db.query('PRAGMA table_info(event_archive_index)').all() as { name: string }[];
    if (!columns.some(column => column.name === 'event_type'))
      db.run('ALTER TABLE event_archive_index ADD COLUMN event_type TEXT');
  }
}

function ensureArchiveSchema(db: Database, blockBytes = EVENT_BLOCK_BYTES, level = EVENT_ZSTD_LEVEL) {
  if (tableExists(db, 'event_archive_meta')) {
    const version = db.query("SELECT value FROM event_archive_meta WHERE name = 'version'").get() as { value: string } | null;
    if (version && version.value !== String(EVENT_ARCHIVE_VERSION)) throw new Error('Неподдерживаемая версия архива событий');
  }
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
  db.run(`CREATE TABLE IF NOT EXISTS event_archive_index (
    event_rowid INTEGER PRIMARY KEY,
    session_id INTEGER NOT NULL,
    time TEXT NOT NULL,
    block_id INTEGER NOT NULL,
    offset INTEGER NOT NULL,
    length INTEGER NOT NULL,
    summary_pilot INTEGER NOT NULL DEFAULT 0,
    has_call_id INTEGER NOT NULL DEFAULT 0,
    event_type TEXT
  )`);
  upgradeEventArchiveSchema(db);
  db.run('CREATE INDEX IF NOT EXISTS event_archive_blocks_session ON event_archive_blocks(session_id, id)');
  db.run('CREATE INDEX IF NOT EXISTS event_archive_session_rowid ON event_archive_index(session_id, event_rowid)');
  db.run('CREATE INDEX IF NOT EXISTS event_archive_block_offset ON event_archive_index(block_id, offset)');
  db.run('CREATE TABLE IF NOT EXISTS event_archive_meta (name TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.run("INSERT OR IGNORE INTO event_archive_meta(name, value) VALUES ('version', ?)", [String(EVENT_ARCHIVE_VERSION)]);
  db.run("INSERT OR IGNORE INTO event_archive_meta(name, value) VALUES ('block_bytes', ?)", [String(blockBytes)]);
  db.run("INSERT OR IGNORE INTO event_archive_meta(name, value) VALUES ('zstd_level', ?)", [String(level)]);
  refreshChatRepliesView(db);
}

export function refreshChatRepliesView(db: Database) {
  if (!tableExists(db, 'secretary_replies') || !tableExists(db, 'events')) return;
  const archived = tableExists(db, 'event_archive_index') ? `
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

function mutationToken(db: Database) {
  const changes = (db.query('SELECT total_changes() AS n').get() as { n: number }).n;
  const version = (db.query('PRAGMA data_version').get() as { data_version: number }).data_version;
  return changes + ':' + version;
}

function cacheFor(db: Database) {
  const token = mutationToken(db);
  let entry = cache.get(db);
  if (!entry || entry.token !== token) {
    entry = { entries: new Map(), bytes: 0, token, validated: new Set() };
    cache.set(db, entry);
  }
  return entry;
}

export function invalidateEventCache(db: Database) {
  cache.delete(db);
  readCaches.delete(db);
}

export function eventReadCache(db: Database) {
  const token = mutationToken(db);
  let entry = readCaches.get(db);
  if (!entry || entry.token !== token) {
    entry = { journal: new Map(), origin: new Map(), token };
    readCaches.set(db, entry);
  }
  return entry;
}

export function parseEventRow(row: { json: string }) {
  if (parsedRows.has(row)) return parsedRows.get(row);
  const parsed = JSON.parse(row.json);
  parsedRows.set(row, parsed);
  return parsed;
}

function deriveEvent(event: any) {
  const summary = event && typeof event === 'object' && (event.summaryPilot === 1 || event.summaryPilot === true) ? 1 : 0;
  const call = event && typeof event === 'object' && event.callId !== undefined && event.callId !== null ? 1 : 0;
  const type = event && typeof event === 'object' && typeof event.type === 'string' ? event.type : null;
  return { summary, call, type };
}

function eventMatches(derived: { summary: number; type: string | null }, options: EventRowOptions) {
  if (options.excludeSummaryPilot && derived.summary === 1) return false;
  if (options.types && (!derived.type || !options.types.includes(derived.type))) return false;
  return true;
}

function parseBlock(raw: Buffer): ParsedBlock {
  if (raw.length < BLOCK_HEADER_BYTES || !raw.subarray(0, 8).equals(BLOCK_MAGIC))
    throw new Error('Повреждён блок архива событий');
  const version = raw.readUInt32LE(8);
  if (version !== EVENT_ARCHIVE_VERSION) throw new Error('Неподдерживаемая версия блока архива событий');
  const metaLength = raw.readUInt32LE(12);
  if (metaLength <= 0 || BLOCK_HEADER_BYTES + metaLength > raw.length)
    throw new Error('Повреждён блок архива событий');
  let meta: any;
  try {
    meta = JSON.parse(raw.subarray(BLOCK_HEADER_BYTES, BLOCK_HEADER_BYTES + metaLength).toString('utf8'));
  } catch {
    throw new Error('Повреждены метаданные блока архива событий');
  }
  if (!meta || typeof meta !== 'object' || meta.version !== EVENT_ARCHIVE_VERSION)
    throw new Error('Повреждены метаданные блока архива событий');
  const sessionId = meta.session_id;
  const firstRowid = meta.first_rowid;
  const lastRowid = meta.last_rowid;
  const count = meta.count;
  if (!Number.isSafeInteger(sessionId) || !Number.isSafeInteger(firstRowid) || firstRowid <= 0 ||
      !Number.isSafeInteger(lastRowid) || lastRowid < firstRowid || !Number.isSafeInteger(count) || count <= 0 ||
      !Array.isArray(meta.entries) || meta.entries.length !== count)
    throw new Error('Повреждены метаданные блока архива событий');
  const payloadStart = BLOCK_HEADER_BYTES + metaLength;
  const payload = raw.subarray(payloadStart);
  const entries: ParsedEntry[] = [];
  const byRowid = new Map<number, ParsedEntry>();
  let expectedOffset = 0;
  let previousRowid = 0;
  for (const value of meta.entries) {
    if (!Array.isArray(value) || value.length !== 8) throw new Error('Повреждены метаданные события в архиве');
    const [rowid, entrySession, time, offset, length, summary, call, eventType] = value;
    if (!Number.isSafeInteger(rowid) || rowid <= previousRowid || rowid > lastRowid) throw new Error('Повреждён порядок событий в архиве');
    if (entrySession !== sessionId || !Number.isSafeInteger(entrySession)) throw new Error('Архив событий смешивает сессии');
    if (typeof time !== 'string' || !Number.isSafeInteger(offset) || offset < 0 || offset !== expectedOffset ||
        !Number.isSafeInteger(length) || length <= 0 || offset + length > payload.length ||
        (summary !== 0 && summary !== 1) || (call !== 0 && call !== 1) ||
        (eventType !== null && typeof eventType !== 'string'))
      throw new Error('Повреждены метаданные события в архиве');
    const entry: ParsedEntry = {
      rowid, session_id: sessionId, time, offset, length,
      summary_pilot: summary, has_call_id: call, event_type: eventType,
    };
    entries.push(entry);
    byRowid.set(rowid, entry);
    expectedOffset += length;
    previousRowid = rowid;
  }
  if (!entries.length || entries[0].rowid !== firstRowid || entries[entries.length - 1].rowid !== lastRowid ||
      expectedOffset !== payload.length)
    throw new Error('Повреждён блок архива событий');
  return { sessionId, firstRowid, lastRowid, count, payload, rawSize: raw.length, entries, byRowid };
}

function decodeEntryJson(block: ParsedBlock, entry: ParsedEntry) {
  const slice = block.payload.subarray(entry.offset, entry.offset + entry.length);
  const text = slice.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(slice)) throw new Error('Повреждён JSON события в архиве');
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { throw new Error('Повреждён JSON события в архиве'); }
  const derived = deriveEvent(parsed);
  if (derived.summary !== entry.summary_pilot || derived.call !== entry.has_call_id || derived.type !== entry.event_type)
    throw new Error('Метаданные события в архиве не совпали с JSON');
  return { json: text, parsed };
}

function validateEntryJson(block: ParsedBlock, entry: ParsedEntry) {
  return decodeEntryJson(block, entry).json;
}

function archivedRow(block: ParsedBlock, entry: ParsedEntry): EventRow {
  const decoded = decodeEntryJson(block, entry);
  const row: EventRow = { rowid: entry.rowid, session_id: entry.session_id, time: entry.time, json: decoded.json };
  parsedRows.set(row, decoded.parsed);
  return row;
}

function validateBlockJson(block: ParsedBlock) {
  for (const entry of block.entries) validateEntryJson(block, entry);
}

function loadBlock(db: Database, id: number, bypassCache = false): ParsedBlock {
  const entry = bypassCache ? undefined : cacheFor(db);
  const cached = entry?.entries.get(id);
  if (cached) {
    entry!.entries.delete(id);
    entry!.entries.set(id, cached);
    return cached;
  }
  const row = db.query<BlockRow & { data: Uint8Array }, [number]>(
    'SELECT id, session_id, first_rowid, last_rowid, event_count, raw_size, sha256, compressed_sha256, data FROM event_archive_blocks WHERE id = ?'
  ).get(id);
  if (!row) throw new Error('В архиве событий отсутствует блок ' + id);
  if (typeof row.compressed_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(row.compressed_sha256))
    throw new Error('Повреждён архив событий: блок ' + id);
  const compressed = Buffer.from(row.data);
  if (hash(compressed) !== row.compressed_sha256) throw new Error('Повреждён архив событий: блок ' + id);
  let raw: Buffer;
  try {
    raw = Buffer.from(Bun.zstdDecompressSync(compressed));
  } catch {
    throw new Error('Повреждён архив событий: блок ' + id);
  }
  if (raw.length !== row.raw_size || hash(raw) !== row.sha256)
    throw new Error('Повреждён архив событий: блок ' + id);
  const block = parseBlock(raw);
  if (row.session_id !== block.sessionId || row.first_rowid !== block.firstRowid ||
      row.last_rowid !== block.lastRowid || row.event_count !== block.count || row.raw_size !== raw.length)
    throw new Error('Метаданные блока архива событий не совпали с независимыми метаданными');
  if (!bypassCache && raw.length <= EVENT_CACHE_BYTES) {
    const target = entry!;
    target.entries.set(id, block);
    target.bytes += raw.length;
    while (target.bytes > EVENT_CACHE_BYTES) {
      const first = target.entries.keys().next().value as number | undefined;
      if (first === undefined) break;
      const removed = target.entries.get(first)!;
      target.entries.delete(first);
      target.bytes -= removed.rawSize;
    }
  }
  return block;
}

function compareEntryWithIndex(entry: ParsedEntry, row: IndexMeta) {
  if (entry.rowid !== row.event_rowid || entry.session_id !== row.session_id || entry.time !== row.time ||
      entry.offset !== row.offset || entry.length !== row.length ||
      entry.summary_pilot !== Number(row.summary_pilot) || entry.has_call_id !== Number(row.has_call_id) ||
      entry.event_type !== (row.event_type ?? null))
    throw new Error('Повреждён индекс архива событий');
}

function decodeIndexedDetailed(db: Database, row: IndexMeta, bypassCache = false) {
  const block = loadBlock(db, row.block_id, bypassCache);
  if (block.sessionId !== row.session_id) throw new Error('Архив событий смешивает сессии');
  const entry = block.byRowid.get(row.event_rowid);
  if (!entry) throw new Error('Событие не принадлежит блоку архива');
  compareEntryWithIndex(entry, row);
  const decoded = decodeEntryJson(block, entry);
  return { json: decoded.json, parsed: decoded.parsed, entry, block };
}

function indexRowsForBlock(db: Database, blockId: number) {
  return db.query<IndexMeta, [number]>(
    'SELECT event_rowid, session_id, time, block_id, offset, length, summary_pilot, has_call_id, event_type FROM event_archive_index WHERE block_id = ?'
  ).all(blockId);
}

function validateBlockIndex(db: Database, row: BlockRow, bypassCache = true) {
  const block = loadBlock(db, row.id, bypassCache);
  if (block.sessionId !== row.session_id || block.firstRowid !== row.first_rowid ||
      block.lastRowid !== row.last_rowid || block.count !== row.event_count)
    throw new Error('Метаданные блока архива событий не совпали');
  validateBlockJson(block);
  const indexRows = indexRowsForBlock(db, row.id);
  if (indexRows.length !== block.entries.length) throw new Error('Повреждён индекс архива событий');
  const map = new Map(indexRows.map(item => [item.event_rowid, item]));
  if (map.size !== indexRows.length) throw new Error('Повреждён индекс архива событий');
  for (const entry of block.entries) {
    const indexed = map.get(entry.rowid);
    if (!indexed || indexed.block_id !== row.id) throw new Error('Повреждён индекс архива событий');
    compareEntryWithIndex(entry, indexed);
    map.delete(entry.rowid);
  }
  if (map.size) throw new Error('Повреждён индекс архива событий');
  return { block, indexRows };
}

type LiveRow = { rowid: number; session_id: number; time: string; json: string };
type LiveStream = { order: 'asc' | 'desc'; cursor: number; done: boolean; buffer: LiveRow[]; pos: number };

function makeLiveStream(order: 'asc' | 'desc', after?: number, before?: number): LiveStream {
  return {
    order,
    cursor: order === 'asc' ? (after ?? Number.MIN_SAFE_INTEGER) : (before ?? Number.MAX_SAFE_INTEGER),
    done: false,
    buffer: [],
    pos: 0,
  };
}

function refillLive(db: Database, stream: LiveStream, sessionId: number, options: EventRowOptions) {
  stream.buffer = [];
  stream.pos = 0;
  if (stream.done) return;
  const order = stream.order === 'asc' ? 'ASC' : 'DESC';
  const op = stream.order === 'asc' ? '>' : '<';
  const limit = Math.max(1, Math.min(BATCH, options.limit ?? BATCH));
  let sql = `SELECT rowid, session_id, time, json FROM events WHERE session_id = ? AND rowid ${op} ?`;
  const params: (number | string)[] = [sessionId, stream.cursor];
  if (stream.order === 'asc' && options.beforeRowid !== undefined) { sql += ' AND rowid < ?'; params.push(options.beforeRowid); }
  if (stream.order === 'desc' && options.afterRowid !== undefined) { sql += ' AND rowid > ?'; params.push(options.afterRowid); }
  if (options.excludeSummaryPilot) sql += " AND CASE WHEN json_valid(json) THEN json_extract(json, '$.summaryPilot') IS NOT 1 ELSE 1 END";
  if (options.types) {
    if (!options.types.length) { stream.done = true; return; }
    sql += " AND CASE WHEN json_valid(json) THEN json_extract(json, '$.type') IN (" + options.types.map(() => '?').join(',') + ") ELSE 0 END";
    params.push(...options.types);
  }
  sql += ` ORDER BY rowid ${order} LIMIT ?`;
  params.push(limit);
  const rows = db.query(sql).all(...params) as LiveRow[];
  stream.buffer = rows;
  if (rows.length) stream.cursor = rows[rows.length - 1].rowid;
  if (rows.length < limit) stream.done = true;
}

function peekLive(db: Database, stream: LiveStream, sessionId: number, options: EventRowOptions) {
  if (stream.pos >= stream.buffer.length && !stream.done) refillLive(db, stream, sessionId, options);
  return stream.pos < stream.buffer.length ? stream.buffer[stream.pos] : undefined;
}

function validatePresentBlockIndex(db: Database, blockId: number, block: ParsedBlock) {
  const state = cacheFor(db);
  if (state.validated.has(blockId)) return;
  const rows = indexRowsForBlock(db, blockId);
  const map = new Map(rows.map(row => [row.event_rowid, row]));
  for (const entry of block.entries) {
    const indexed = map.get(entry.rowid);
    if (!indexed) continue;
    compareEntryWithIndex(entry, indexed);
    map.delete(entry.rowid);
  }
  if (map.size) throw new Error('В индексе архива есть лишние записи');
  state.validated.add(blockId);
}

function* archiveBlockRows(db: Database, sessionId: number, options: EventRowOptions): Generator<EventRow> {
  const order = options.order ?? 'asc';
  let sql = 'SELECT id, session_id, first_rowid, last_rowid, event_count, raw_size, sha256, compressed_sha256 FROM event_archive_blocks WHERE session_id = ?';
  const params: (number | string)[] = [sessionId];
  if (options.afterRowid !== undefined) { sql += ' AND last_rowid > ?'; params.push(options.afterRowid); }
  if (options.beforeRowid !== undefined) { sql += ' AND first_rowid < ?'; params.push(options.beforeRowid); }
  sql += order === 'asc' ? ' ORDER BY first_rowid ASC, id ASC' : ' ORDER BY last_rowid DESC, id DESC';
  const blocks = db.query(sql).all(...params) as BlockRow[];
  let previousBoundary: number | undefined;
  for (const row of blocks) {
    const block = loadBlock(db, row.id, false);
    if (block.sessionId !== sessionId) throw new Error('Архив событий смешивает сессии');
    if (previousBoundary !== undefined) {
      if (order === 'asc' ? block.firstRowid <= previousBoundary : block.lastRowid >= previousBoundary)
        throw new Error('Повреждён порядок блоков архива событий');
    }
    previousBoundary = order === 'asc' ? block.lastRowid : block.firstRowid;
    validatePresentBlockIndex(db, row.id, block);
    if (order === 'asc') {
      for (const entry of block.entries) {
        if (options.afterRowid !== undefined && entry.rowid <= options.afterRowid) continue;
        if (options.beforeRowid !== undefined && entry.rowid >= options.beforeRowid) continue;
        if (!eventMatches({ summary: entry.summary_pilot, type: entry.event_type }, options)) continue;
        yield archivedRow(block, entry);
      }
    } else {
      for (let i = block.entries.length - 1; i >= 0; i--) {
        const entry = block.entries[i];
        if (options.afterRowid !== undefined && entry.rowid <= options.afterRowid) continue;
        if (options.beforeRowid !== undefined && entry.rowid >= options.beforeRowid) continue;
        if (!eventMatches({ summary: entry.summary_pilot, type: entry.event_type }, options)) continue;
        yield archivedRow(block, entry);
      }
    }
  }
}

export function* archivedEventsInTimeRange(db: Database, fromTime: string, toTime: string) {
  if (!hasEventArchive(db)) return;
  let cursor = 0;
  while (true) {
    const rows = db.query<BlockRow, [number]>(
      'SELECT id, session_id, first_rowid, last_rowid, event_count, raw_size, sha256, compressed_sha256 FROM event_archive_blocks WHERE id > ? ORDER BY id LIMIT 64'
    ).all(cursor);
    if (!rows.length) break;
    for (const row of rows) {
      cursor = row.id;
      const block = loadBlock(db, row.id, true);
      for (const entry of block.entries) {
        if (entry.time < fromTime || entry.time >= toTime) continue;
        yield archivedRow(block, entry);
      }
    }
    if (rows.length < 64) break;
  }
}

export function* eventRows(db: Database, sessionId: number, options: EventRowOptions = {}): Generator<EventRow> {
  const order = options.order ?? 'asc';
  if (!Number.isSafeInteger(sessionId)) throw new Error('Некорректная сессия');
  if (options.limit !== undefined && options.limit <= 0) return;
  const archived = hasEventArchive(db);
  if (!archived) {
    let sql = 'SELECT rowid, session_id, time, json FROM events WHERE session_id = ?';
    const params: (number | string)[] = [sessionId];
    if (options.afterRowid !== undefined) { sql += ' AND rowid > ?'; params.push(options.afterRowid); }
    if (options.beforeRowid !== undefined) { sql += ' AND rowid < ?'; params.push(options.beforeRowid); }
    if (options.excludeSummaryPilot) sql += " AND CASE WHEN json_valid(json) THEN json_extract(json, '$.summaryPilot') IS NOT 1 ELSE 1 END";
    if (options.types) {
      if (!options.types.length) return;
      sql += " AND CASE WHEN json_valid(json) THEN json_extract(json, '$.type') IN (" + options.types.map(() => '?').join(',') + ") ELSE 0 END";
      params.push(...options.types);
    }
    sql += ` ORDER BY rowid ${order === 'asc' ? 'ASC' : 'DESC'}`;
    if (options.limit !== undefined) { sql += ' LIMIT ?'; params.push(options.limit); }
    using statement = db.prepare(sql);
    for (const row of statement.iterate(...params) as IterableIterator<LiveRow>) yield row;
    return;
  }
  const live = makeLiveStream(order, options.afterRowid, options.beforeRowid);
  const archive = archiveBlockRows(db, sessionId, options);
  let archiveHead = archive.next();
  let count = 0;
  while (options.limit === undefined || count < options.limit) {
    const liveRow = peekLive(db, live, sessionId, options);
    const archiveRow = archiveHead.done ? undefined : archiveHead.value;
    if (!liveRow && !archiveRow) return;
    if (liveRow && archiveRow && liveRow.rowid === archiveRow.rowid)
      throw new Error('Событие ' + liveRow.rowid + ' одновременно находится в events и архиве');
    const takeLive = liveRow && (!archiveRow || (order === 'asc' ? liveRow.rowid < archiveRow.rowid : liveRow.rowid > archiveRow.rowid));
    if (takeLive) {
      live.pos++;
      count++;
      yield { rowid: liveRow!.rowid, session_id: liveRow!.session_id, time: liveRow!.time, json: liveRow!.json };
    } else {
      const value = archiveRow!;
      archiveHead = archive.next();
      count++;
      yield value;
    }
  }
}

function findArchivedFromBlocks(db: Database, rowid: number): { block: ParsedBlock; entry: ParsedEntry } | null {
  const rows = db.query<BlockRow, [number, number]>(
    `SELECT id, session_id, first_rowid, last_rowid, event_count, raw_size, sha256, compressed_sha256
     FROM event_archive_blocks WHERE first_rowid <= ? AND last_rowid >= ? ORDER BY id`
  ).all(rowid, rowid);
  let found: { block: ParsedBlock; entry: ParsedEntry } | null = null;
  for (const row of rows) {
    const block = loadBlock(db, row.id, false);
    const entry = block.byRowid.get(rowid);
    if (!entry) continue;
    if (found) throw new Error('Событие ' + rowid + ' находится в нескольких блоках архива');
    found = { block, entry };
  }
  return found;
}

export function eventById(db: Database, rowid: number): EventRow | null {
  if (!Number.isSafeInteger(rowid)) return null;
  const live = db.query<{ session_id: number; time: string; json: string }, [number]>(
    'SELECT session_id, time, json FROM events WHERE rowid = ?'
  ).get(rowid);
  const archived = hasEventArchive(db);
  const indexed = archived ? db.query<IndexMeta, [number]>(
    'SELECT event_rowid, session_id, time, block_id, offset, length, summary_pilot, has_call_id, event_type FROM event_archive_index WHERE event_rowid = ?'
  ).get(rowid) : null;
  if (live && indexed) throw new Error('Событие ' + rowid + ' одновременно находится в events и архиве');
  if (live) return { rowid, ...live };
  if (indexed) {
    const decoded = decodeIndexedDetailed(db, indexed);
    const row: EventRow = { rowid, session_id: decoded.entry.session_id, time: decoded.entry.time, json: decoded.json };
    parsedRows.set(row, decoded.parsed);
    return row;
  }
  if (!archived) return null;
  const fallback = findArchivedFromBlocks(db, rowid);
  if (!fallback) return null;
  return archivedRow(fallback.block, fallback.entry);
}

export function eventsByRowids(db: Database, rowids: readonly number[]): Map<number, EventRow> {
  const ids = [...new Set(rowids)].filter(Number.isSafeInteger);
  const result = new Map<number, EventRow>();
  if (!ids.length) return result;
  const archived = hasEventArchive(db);
  for (const part of chunks(ids, 200)) {
    const placeholders = part.map(() => '?').join(',');
    const live = db.query<{ rowid: number; session_id: number; time: string; json: string }, number[]>(
      `SELECT rowid, session_id, time, json FROM events WHERE rowid IN (${placeholders})`
    ).all(...part);
    const liveMap = new Map(live.map(row => [row.rowid, row]));
    const indexRows = archived ? db.query<IndexMeta, number[]>(
      `SELECT event_rowid, session_id, time, block_id, offset, length, summary_pilot, has_call_id, event_type
       FROM event_archive_index WHERE event_rowid IN (${placeholders})`
    ).all(...part) : [];
    const indexMap = new Map(indexRows.map(row => [row.event_rowid, row]));
    for (const id of part) {
      const liveRow = liveMap.get(id);
      const indexed = indexMap.get(id);
      if (liveRow && indexed) throw new Error('Событие ' + id + ' одновременно находится в events и архиве');
      if (liveRow) { result.set(id, liveRow); continue; }
      if (indexed) {
        const decoded = decodeIndexedDetailed(db, indexed);
        const row: EventRow = { rowid: id, session_id: decoded.entry.session_id, time: decoded.entry.time, json: decoded.json };
        parsedRows.set(row, decoded.parsed);
        result.set(id, row);
        continue;
      }
      if (!archived) continue;
      const fallback = findArchivedFromBlocks(db, id);
      if (!fallback) continue;
      result.set(id, archivedRow(fallback.block, fallback.entry));
    }
  }
  return result;
}

export function eventTime(db: Database, rowid: number): string | null {
  if (!Number.isSafeInteger(rowid)) return null;
  const live = db.query<{ time: string }, [number]>('SELECT time FROM events WHERE rowid = ?').get(rowid);
  const archived = hasEventArchive(db);
  const indexed = archived ? db.query<IndexMeta, [number]>(
    'SELECT event_rowid, session_id, time, block_id, offset, length, summary_pilot, has_call_id, event_type FROM event_archive_index WHERE event_rowid = ?'
  ).get(rowid) : null;
  if (live && indexed) throw new Error('Событие ' + rowid + ' одновременно находится в events и архиве');
  if (live) return live.time;
  if (indexed) return decodeIndexedDetailed(db, indexed).entry.time;
  if (!archived) return null;
  const fallback = findArchivedFromBlocks(db, rowid);
  if (!fallback) return null;
  validateEntryJson(fallback.block, fallback.entry);
  return fallback.entry.time;
}

export function maxEventRowid(db: Database, sessionId: number) {
  const live = (db.query<{ id: number }, [number]>('SELECT coalesce(max(rowid), 0) AS id FROM events WHERE session_id = ?').get(sessionId))!.id;
  if (!hasEventArchive(db)) return live;
  let max = live;
  const top = db.query<IndexMeta, [number]>(
    `SELECT event_rowid, session_id, time, block_id, offset, length, summary_pilot, has_call_id, event_type
     FROM event_archive_index WHERE session_id = ? ORDER BY event_rowid DESC LIMIT 1`
  ).get(sessionId);
  if (top) max = Math.max(max, decodeIndexedDetailed(db, top).entry.rowid);
  const blockRow = db.query<BlockRow, [number]>(
    `SELECT id, session_id, first_rowid, last_rowid, event_count, raw_size, sha256, compressed_sha256
     FROM event_archive_blocks WHERE session_id = ? ORDER BY last_rowid DESC LIMIT 1`
  ).get(sessionId);
  if (blockRow) {
    const block = loadBlock(db, blockRow.id);
    if (block.sessionId !== sessionId) throw new Error('Архив событий смешивает сессии');
    max = Math.max(max, block.lastRowid);
  }
  return max;
}

export function hasSessionEvents(db: Database, sessionId: number) {
  if (db.query('SELECT 1 FROM events WHERE session_id = ? LIMIT 1').get(sessionId)) return true;
  if (!hasEventArchive(db)) return false;
  if (db.query('SELECT 1 FROM event_archive_blocks WHERE session_id = ? LIMIT 1').get(sessionId)) return true;
  return !!db.query('SELECT 1 FROM event_archive_index WHERE session_id = ? LIMIT 1').get(sessionId);
}

export function eventSessionIds(db: Database) {
  const ids = new Set<number>();
  for (const row of db.query('SELECT DISTINCT session_id FROM events').all() as { session_id: number }[]) ids.add(row.session_id);
  if (hasEventArchive(db)) {
    for (const row of db.query('SELECT DISTINCT session_id FROM event_archive_blocks').all() as { session_id: number }[]) ids.add(row.session_id);
    for (const row of db.query('SELECT DISTINCT session_id FROM event_archive_index').all() as { session_id: number }[]) ids.add(row.session_id);
  }
  return [...ids].sort((a, b) => a - b);
}

function dropAllEventTriggers(db: Database) {
  const triggers = db.query("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'events'").all() as { name: string; sql: string }[];
  for (const trigger of triggers) db.run('DROP TRIGGER "' + trigger.name.replace(/"/g, '""') + '"');
  return triggers;
}

function restoreEventTriggers(db: Database, triggers: { name: string; sql: string }[]) {
  for (const trigger of triggers) if (trigger.sql) db.run(trigger.sql);
}

function bumpDeletedMax(db: Database, rowid: number) {
  if (!tableExists(db, 'deleted_event_max')) return;
  db.run('UPDATE deleted_event_max SET id = CASE WHEN id < ? THEN ? ELSE id END WHERE singleton = 1', [rowid, rowid]);
}

function chunks<T>(values: readonly T[], size = 400) {
  const result: T[][] = [];
  for (let i = 0; i < values.length; i += size) result.push(values.slice(i, i + size));
  return result;
}

function deleteInChunks(db: Database, table: string, column: string, ids: readonly number[]) {
  for (const part of chunks(ids)) {
    if (!part.length) continue;
    db.run(`DELETE FROM ${table} WHERE ${column} IN (${part.map(() => '?').join(',')})`, part);
  }
}

export function deleteArchivedEvents(db: Database, sessionId: number) {
  const hasBlocks = tableExists(db, 'event_archive_blocks');
  const hasIndex = tableExists(db, 'event_archive_index');
  const blockIds = new Set<number>();
  if (hasBlocks)
    for (const row of db.query<{ id: number }, [number]>('SELECT id FROM event_archive_blocks WHERE session_id = ?').all(sessionId))
      blockIds.add(row.id);
  if (hasIndex)
    for (const row of db.query<{ block_id: number }, [number]>('SELECT DISTINCT block_id FROM event_archive_index WHERE session_id = ?').all(sessionId))
      blockIds.add(row.block_id);
  const innerRowids: number[] = [];
  let maxRowid = 0;
  if (hasBlocks) {
    for (const id of blockIds) {
      const block = loadBlock(db, id, true);
      if (block.sessionId !== sessionId) throw new Error('Архив событий смешивает сессии');
      for (const entry of block.entries) {
        innerRowids.push(entry.rowid);
        if (entry.rowid > maxRowid) maxRowid = entry.rowid;
      }
    }
  } else if (hasIndex) {
    for (const row of db.query<{ event_rowid: number }, [number]>('SELECT event_rowid FROM event_archive_index WHERE session_id = ?').all(sessionId)) {
      innerRowids.push(row.event_rowid);
      if (row.event_rowid > maxRowid) maxRowid = row.event_rowid;
    }
  }
  if (hasIndex) {
    for (const row of db.query<{ id: number }, [number]>('SELECT DISTINCT block_id AS id FROM event_archive_index WHERE session_id = ?').all(sessionId))
      blockIds.add(row.id);
    db.run('DELETE FROM event_archive_index WHERE session_id = ?', [sessionId]);
    deleteInChunks(db, 'event_archive_index', 'block_id', [...blockIds]);
    deleteInChunks(db, 'event_archive_index', 'event_rowid', innerRowids);
  }
  if (tableExists(db, 'message_search')) {
    db.run('DELETE FROM message_search WHERE session_id = ?', [sessionId]);
    deleteInChunks(db, 'message_search', 'rowid', innerRowids);
  }
  if (tableExists(db, 'secretary_replies')) {
    db.run('DELETE FROM secretary_replies WHERE session_id = ?', [sessionId]);
    deleteInChunks(db, 'secretary_replies', 'cursor', innerRowids);
  }
  if (tableExists(db, 'confirmed_replies')) {
    db.run('DELETE FROM confirmed_replies WHERE session_id = ?', [sessionId]);
    deleteInChunks(db, 'confirmed_replies', 'cursor', innerRowids);
  }
  if (tableExists(db, 'call_turns')) {
    db.run('DELETE FROM call_turns WHERE session_id = ?', [sessionId]);
    deleteInChunks(db, 'call_turns', 'event_id', innerRowids);
  }
  bumpDeletedMax(db, maxRowid);
  let blocksDeleted = 0;
  if (hasBlocks) {
    if (blockIds.size) {
      const ids = [...blockIds];
      for (const part of chunks(ids)) blocksDeleted += db.run(`DELETE FROM event_archive_blocks WHERE id IN (${part.map(() => '?').join(',')})`, part).changes;
    } else blocksDeleted += db.run('DELETE FROM event_archive_blocks WHERE session_id = ?', [sessionId]).changes;
  }
  invalidateEventCache(db);
  return { events: innerRowids.length, blocks: blocksDeleted };
}

type PendingEntry = Omit<ParsedEntry, 'session_id'> & { session_id: number };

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
  const searchReady = tableExists(db, 'message_search') && tableExists(db, 'search_projection');
  const searchVersion = searchReady
    ? ((db.query('SELECT version FROM search_projection').get() as { version: number } | null)?.version ?? null)
    : null;
  let searchNeedsScan = false;
  if (searchReady && searchVersion !== null) {
    const progress = (db.query('SELECT scanned_through FROM search_projection LIMIT 1').get() as { scanned_through: number | null } | null)?.scanned_through ?? 0;
    const maxLive = (db.query('SELECT coalesce(max(rowid), 0) AS id FROM events').get() as { id: number }).id;
    searchNeedsScan = maxLive > progress;
  }

  for (const sessionId of sessionIds) {
    const result = db.transaction(() => {
      if (searchReady && searchVersion !== null && searchNeedsScan) indexMissingCandidateEvents(db, sessionId);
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
        (event_rowid, session_id, time, block_id, offset, length, summary_pilot, has_call_id, event_type)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);

      let pending: PendingEntry[] = [];
      let chunks: Buffer[] = [];
      let payloadSize = 0;
      let events = 0;
      let bytes = 0;
      let blocks = 0;
      let compressedBytes = 0;
      let maxRowid = 0;

      const flush = () => {
        if (!pending.length) return;
        const payload = Buffer.concat(chunks, payloadSize);
        const first = pending[0].rowid;
        const last = pending[pending.length - 1].rowid;
        const meta = {
          version: EVENT_ARCHIVE_VERSION,
          session_id: sessionId,
          first_rowid: first,
          last_rowid: last,
          count: pending.length,
          entries: pending.map(item => [
            item.rowid, item.session_id, item.time, item.offset, item.length,
            item.summary_pilot, item.has_call_id, item.event_type,
          ]),
        };
        const metaBytes = Buffer.from(JSON.stringify(meta), 'utf8');
        const header = Buffer.allocUnsafe(BLOCK_HEADER_BYTES);
        BLOCK_MAGIC.copy(header, 0);
        header.writeUInt32LE(EVENT_ARCHIVE_VERSION, 8);
        header.writeUInt32LE(metaBytes.length, 12);
        const raw = Buffer.concat([header, metaBytes, payload]);
        const compressed = Buffer.from(Bun.zstdCompressSync(raw, { level: zstdLevel }));
        const restored = Buffer.from(Bun.zstdDecompressSync(compressed));
        if (restored.length !== raw.length || !restored.equals(raw))
          throw new Error('Ошибка проверки сжатого блока событий');
        const inserted = insertBlock.run(sessionId, first, last, pending.length, raw.length, hash(raw), hash(compressed), compressed, new Date().toISOString());
        const blockId = Number(inserted.lastInsertRowid);
        for (const item of pending)
          insertIndex.run(item.rowid, sessionId, item.time, blockId, item.offset, item.length, item.summary_pilot, item.has_call_id, item.event_type);
        blocks++;
        compressedBytes += compressed.length;
        pending = [];
        chunks = [];
        payloadSize = 0;
      };

      for (const row of rows.iterate(...params)) {
        if (!row || !row.raw) continue;
        if (row.raw.byteLength > maxEventBytes) continue;
        let parsed: any;
        try { parsed = JSON.parse(Buffer.from(row.raw).toString('utf8')); } catch { continue; }
        const bytesRow = Buffer.from(row.raw);
        if (pending.length && payloadSize + bytesRow.length > blockBytes) flush();
        const derived = deriveEvent(parsed);
        pending.push({
          rowid: row.rowid, session_id: sessionId, time: row.time, offset: payloadSize, length: bytesRow.length,
          summary_pilot: derived.summary, has_call_id: derived.call, event_type: derived.type,
        });
        chunks.push(bytesRow);
        payloadSize += bytesRow.length;
        events++;
        bytes += bytesRow.length;
        if (row.rowid > maxRowid) maxRowid = row.rowid;
        if (payloadSize >= blockBytes) flush();
      }
      flush();
      if (!events) return null;

      const saved = dropAllEventTriggers(db);
      const deleted = db.query(`DELETE FROM events WHERE session_id = ?
        AND EXISTS (SELECT 1 FROM event_archive_index a WHERE a.event_rowid = events.rowid AND a.session_id = ?)`).run(sessionId, sessionId).changes;
      restoreEventTriggers(db, saved);
      if (deleted !== events) throw new Error('Не совпало число перенесённых событий');
      bumpDeletedMax(db, maxRowid);
      db.run("INSERT INTO event_archive_meta(name, value) VALUES ('updated_at', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value", [new Date().toISOString()]);
      if (searchReady && searchVersion !== null)
        db.run("INSERT INTO event_archive_meta(name, value) VALUES ('search_projection', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value", [String(searchVersion)]);
      if (searchReady) {
        const liveMax = (db.query('SELECT coalesce(max(rowid), 0) AS id FROM events').get() as { id: number }).id;
        db.run('UPDATE search_projection SET scanned_through = CASE WHEN scanned_through > ? THEN ? ELSE scanned_through END', [liveMax, liveMax]);
      }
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

function blockRowsById(db: Database, afterId: number, sessionId?: number) {
  if (sessionId === undefined) {
    return db.query<BlockRow, [number]>(`SELECT id, session_id, first_rowid, last_rowid, event_count, raw_size, sha256, compressed_sha256
      FROM event_archive_blocks WHERE id > ? ORDER BY id LIMIT 64`).all(afterId);
  }
  return db.query<BlockRow, [number, number]>(`SELECT id, session_id, first_rowid, last_rowid, event_count, raw_size, sha256, compressed_sha256
    FROM event_archive_blocks WHERE session_id = ? AND id > ? ORDER BY id LIMIT 64`).all(sessionId, afterId);
}

function preflightRestore(db: Database) {
  if (db.query('SELECT 1 FROM event_archive_index a LEFT JOIN event_archive_blocks b ON b.id = a.block_id WHERE b.id IS NULL LIMIT 1').get())
    throw new Error('В индексе архива есть записи без блоков');
  if (db.query('SELECT 1 FROM event_archive_index a JOIN events e ON e.rowid = a.event_rowid LIMIT 1').get())
    throw new Error('Событие одновременно находится в events и архиве');
  let cursor = 0;
  let totalEntries = 0;
  while (true) {
    const batch = blockRowsById(db, cursor);
    if (!batch.length) break;
    for (const row of batch) {
      cursor = row.id;
      const { block } = validateBlockIndex(db, row, true);
      totalEntries += block.entries.length;
    }
    if (batch.length < 64) break;
  }
  const indexCount = (db.query('SELECT count(*) AS n FROM event_archive_index').get() as { n: number }).n;
  if (indexCount !== totalEntries) throw new Error('Повреждён индекс архива событий');
}

export function restoreArchivedEvents(db: Database, options: RestoreEventsOptions = {}): RestoreEventsSummary {
  if (!hasEventArchive(db)) return { sessions: 0, events: 0, bytes: 0 };
  const requested = options.sessions ?? (options.sessionId !== undefined ? [options.sessionId] : undefined);
  if (requested && requested.some(id => !Number.isSafeInteger(id))) throw new Error('Некорректная сессия');
  preflightRestore(db);
  const allSessions = (db.query('SELECT DISTINCT session_id AS id FROM event_archive_blocks ORDER BY session_id').all() as { id: number }[]).map(row => row.id);
  if (!allSessions.length) return { sessions: 0, events: 0, bytes: 0 };
  const sessionIds = requested ? [...new Set(requested)].filter(id => allSessions.includes(id)) : allSessions;
  const summary: RestoreEventsSummary = { sessions: 0, events: 0, bytes: 0 };
  for (const sessionId of sessionIds) {
    const result = db.transaction(() => {
      if (db.query('SELECT 1 FROM events e JOIN event_archive_index a ON a.event_rowid = e.rowid WHERE a.session_id = ? LIMIT 1').get(sessionId))
        throw new Error('Событие уже существует в активной таблице');
      const saved = dropAllEventTriggers(db);
      const insert = db.prepare('INSERT INTO events(rowid, session_id, json, time) VALUES (?, ?, CAST(? AS TEXT), ?)');
      let events = 0;
      let bytes = 0;
      let totalEntries = 0;
      let blockCount = 0;
      let cursor = 0;
      while (true) {
        const batch = blockRowsById(db, cursor, sessionId);
        if (!batch.length) break;
        for (const row of batch) {
          cursor = row.id;
          const { block } = validateBlockIndex(db, row, true);
          totalEntries += block.entries.length;
          blockCount++;
          for (const entry of block.entries) {
            const body = block.payload.subarray(entry.offset, entry.offset + entry.length);
            insert.run(entry.rowid, sessionId, body, entry.time);
            events++;
            bytes += entry.length;
          }
          const liveRows = db.query<{ rowid: number; session_id: number; time: string; body: Uint8Array }, [number]>(
            'SELECT rowid, session_id, time, CAST(json AS BLOB) AS body FROM events WHERE rowid IN (SELECT event_rowid FROM event_archive_index WHERE block_id = ?) ORDER BY rowid'
          ).all(row.id);
          if (liveRows.length !== block.entries.length) throw new Error('Число восстановленных событий не совпало');
          for (let i = 0; i < liveRows.length; i++) {
            const live = liveRows[i];
            const entry = block.entries[i];
            const expected = block.payload.subarray(entry.offset, entry.offset + entry.length);
            if (live.rowid !== entry.rowid || live.session_id !== sessionId || live.time !== entry.time || !Buffer.from(live.body).equals(expected))
              throw new Error('Байты восстановленных событий не совпали');
          }
        }
        if (batch.length < 64) break;
      }
      const insertedCount = (db.query<{ n: number }, [number]>(
        'SELECT count(*) AS n FROM events e JOIN event_archive_index a ON a.event_rowid = e.rowid WHERE a.session_id = ? AND e.session_id = a.session_id'
      ).get(sessionId))!.n;
      if (insertedCount !== totalEntries) throw new Error('Число восстановленных событий не совпало с архивом');
      const indexCount = (db.query<{ n: number }, [number]>('SELECT count(*) AS n FROM event_archive_index WHERE session_id = ?').get(sessionId))!.n;
      if (indexCount !== totalEntries) throw new Error('Повреждён индекс архива событий');
      const deletedIndex = db.run('DELETE FROM event_archive_index WHERE session_id = ?', [sessionId]).changes;
      if (deletedIndex !== totalEntries) throw new Error('Не удалось удалить точное число записей индекса');
      const deletedBlocks = db.run('DELETE FROM event_archive_blocks WHERE session_id = ?', [sessionId]).changes;
      if (deletedBlocks !== blockCount) throw new Error('Не удалось удалить точное число блоков архива');
      restoreEventTriggers(db, saved);
      return { events, bytes };
    })();
    invalidateEventCache(db);
    summary.sessions++;
    summary.events += result.events;
    summary.bytes += result.bytes;
    if (db.query('SELECT 1 FROM event_archive_index WHERE session_id = ? LIMIT 1').get(sessionId) ||
        db.query('SELECT 1 FROM event_archive_blocks WHERE session_id = ? LIMIT 1').get(sessionId))
      throw new Error('После восстановления остались записи архива сессии');
  }
  if (!requested) {
    if (db.query('SELECT 1 FROM event_archive_index LIMIT 1').get() || db.query('SELECT 1 FROM event_archive_blocks LIMIT 1').get())
      throw new Error('После общего восстановления остались записи архива');
  } else {
    for (const sessionId of requested) {
      if (db.query('SELECT 1 FROM event_archive_index WHERE session_id = ? LIMIT 1').get(sessionId) ||
          db.query('SELECT 1 FROM event_archive_blocks WHERE session_id = ? LIMIT 1').get(sessionId))
        throw new Error('После восстановления остались записи архива сессии');
    }
  }
  return summary;
}

export function verifyEventArchive(db: Database) {
  if (!hasEventArchive(db)) return { blocks: 0, events: 0, bytes: 0, compressedBytes: 0 };
  if (db.query('SELECT 1 FROM event_archive_index a LEFT JOIN event_archive_blocks b ON b.id = a.block_id WHERE b.id IS NULL LIMIT 1').get())
    throw new Error('В индексе архива есть записи без блоков');
  if (db.query('SELECT 1 FROM event_archive_index a JOIN event_archive_blocks b ON b.id = a.block_id WHERE a.session_id <> b.session_id LIMIT 1').get())
    throw new Error('Архив событий смешивает сессии');
  if (db.query('SELECT 1 FROM event_archive_index a JOIN events e ON e.rowid = a.event_rowid LIMIT 1').get())
    throw new Error('Событие одновременно находится в events и архиве');
  const blocks = db.query<BlockRow & { compressed_size: number }, []>(
    'SELECT id, session_id, first_rowid, last_rowid, event_count, raw_size, sha256, compressed_sha256, length(data) AS compressed_size FROM event_archive_blocks ORDER BY id'
  ).all();
  let events = 0;
  let bytes = 0;
  let compressedBytes = 0;
  for (const row of blocks) {
    const { block, indexRows } = validateBlockIndex(db, row, true);
    events += block.entries.length;
    bytes += block.payload.length;
    compressedBytes += row.compressed_size;
    if (indexRows.length !== block.entries.length) throw new Error('Повреждён индекс архива событий');
  }
  const totalIndex = (db.query('SELECT count(*) AS n FROM event_archive_index').get() as { n: number }).n;
  if (totalIndex !== events) throw new Error('Повреждён индекс архива событий');
  return { blocks: blocks.length, events, bytes, compressedBytes };
}

export function eventArchiveStatus(db: Database): ArchiveStatus {
  const liveEvents = (db.query('SELECT count(*) AS n FROM events').get() as { n: number }).n;
  if (!hasEventArchive(db)) return { blocks: 0, events: 0, jsonBytes: 0, compressedBytes: 0, liveEvents, sessions: 0 };
  const indexCount = (db.query('SELECT count(*) AS n FROM event_archive_index').get() as { n: number }).n;
  const blockSummary = db.query<{ blocks: number; events: number }, []>(
    'SELECT count(*) AS blocks, coalesce(sum(event_count), 0) AS events FROM event_archive_blocks'
  ).get()!;
  if (indexCount !== blockSummary.events) throw new Error('Повреждён индекс архива событий');
  if (db.query('SELECT 1 FROM event_archive_index a LEFT JOIN event_archive_blocks b ON b.id = a.block_id WHERE b.id IS NULL LIMIT 1').get())
    throw new Error('В индексе архива есть записи без блоков');
  const archive = db.query<{ blocks: number; events: number; jsonBytes: number; compressedBytes: number; sessions: number }, []>(`
    SELECT (SELECT count(*) FROM event_archive_blocks) AS blocks,
      (SELECT count(*) FROM event_archive_index) AS events,
      (SELECT coalesce(sum(length), 0) FROM event_archive_index) AS jsonBytes,
      (SELECT coalesce(sum(length(data)), 0) FROM event_archive_blocks) AS compressedBytes,
      (SELECT count(DISTINCT session_id) FROM event_archive_blocks) AS sessions
  `).get()!;
  return { ...archive, liveEvents };
}
