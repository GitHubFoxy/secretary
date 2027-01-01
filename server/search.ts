import type { Database } from 'bun:sqlite';
import { chatMessage } from './chat';
import { eventById, eventRows, eventSessionIds, hasEventArchive, parseEventRow, verifyEventArchive } from './event-archive';

const projectionVersion = 3;

const candidatePredicate = `(CASE WHEN json_valid(json) THEN (
  (json_extract(json, '$.type') IN ('user','owner_reply','result','opencode_result','agy_result','agent_files'))
  OR (json_extract(json, '$.method') = 'item/completed' AND json_extract(json, '$.params.item.type') = 'agentMessage')
) ELSE 0 END)`;

function tableExists(db: Database, name: string) {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function archiveSearchVersion(db: Database) {
  if (!hasEventArchive(db)) return null;
  const row = db.query("SELECT value FROM event_archive_meta WHERE name = 'search_projection'").get() as { value: string } | null;
  return row ? Number(row.value) : null;
}

export function prepareSearch(db: Database) {
  db.run("CREATE VIRTUAL TABLE IF NOT EXISTS message_search USING fts5(text, session_id UNINDEXED, time UNINDEXED, event_id UNINDEXED)");
  db.run('CREATE TABLE IF NOT EXISTS search_projection (version INTEGER NOT NULL, scanned_through INTEGER NOT NULL DEFAULT 0)');
  db.transaction(() => {
    const columns = db.query('PRAGMA table_info(search_projection)').all() as { name: string }[];
    const hadProgress = columns.some(column => column.name === 'scanned_through');
    if (!hadProgress) db.run('ALTER TABLE search_projection ADD COLUMN scanned_through INTEGER NOT NULL DEFAULT 0');
    const row = db.query('SELECT version, scanned_through FROM search_projection LIMIT 1').get() as { version: number; scanned_through: number | null } | null;
    const archived = hasEventArchive(db);
    const archivedVersion = archived ? archiveSearchVersion(db) : null;
    const rebuild = !row || row.version !== projectionVersion || (archived && archivedVersion !== projectionVersion);
    const maxLive = (db.query('SELECT coalesce(max(rowid), 0) AS id FROM events').get() as { id: number }).id;
    if (rebuild) {
      if (archived) verifyEventArchive(db);
      db.run('DROP TRIGGER IF EXISTS events_search_delete');
      db.run('DELETE FROM message_search');
      db.run('DELETE FROM search_projection');
      db.query('INSERT INTO search_projection(version, scanned_through) VALUES (?, ?)').run(projectionVersion, maxLive);
      for (const sessionId of eventSessionIds(db)) for (const event of eventRows(db, sessionId))
        indexEvent(db, event.rowid, event.session_id, parseEventRow(event), event.time);
      if (archived)
        db.run("INSERT INTO event_archive_meta(name, value) VALUES ('search_projection', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value", [String(projectionVersion)]);
    } else {
      let progress = hadProgress ? (row.scanned_through ?? 0) : maxLive;
      if (!hadProgress) db.run('UPDATE search_projection SET scanned_through = ?', [maxLive]);
      if (progress < maxLive) {
        // Direct SQL inserts can bypass writeEvent, so only newer candidate message events
        // absent from FTS are repaired. Bounded batches avoid keeping a statement open while
        // the FTS table is updated.
        const candidates = db.query(`SELECT rowid, session_id, json, time FROM events
          WHERE rowid > ? AND rowid <= ? AND ${candidatePredicate}
            AND NOT EXISTS (SELECT 1 FROM message_search WHERE rowid = events.rowid)
          ORDER BY rowid LIMIT 64`);
        let cursor = progress;
        while (cursor < maxLive) {
          const batch = candidates.all(cursor, maxLive) as { rowid: number; session_id: number; json: string; time: string }[];
          if (!batch.length) break;
          cursor = batch[batch.length - 1].rowid;
          for (const event of batch) indexEvent(db, event.rowid, event.session_id, JSON.parse(event.json), event.time);
          if (batch.length < 64) break;
        }
      }
      db.run('UPDATE search_projection SET scanned_through = CASE WHEN scanned_through < ? THEN ? ELSE scanned_through END', [maxLive, maxLive]);
    }
    db.run(`CREATE TRIGGER IF NOT EXISTS events_search_delete AFTER DELETE ON events BEGIN
      DELETE FROM message_search WHERE rowid = OLD.rowid;
    END`);
  })();
}

export function indexMissingCandidateEvents(db: Database, sessionId?: number) {
  if (!tableExists(db, 'message_search') || !tableExists(db, 'search_projection')) return 0;
  let sql = `SELECT rowid, session_id, json, time FROM events
    WHERE rowid > ? ${sessionId !== undefined ? 'AND session_id = ?' : ''}
      AND ${candidatePredicate}
      AND NOT EXISTS (SELECT 1 FROM message_search WHERE rowid = events.rowid)
    ORDER BY rowid LIMIT 64`;
  let cursor = 0;
  let changed = 0;
  while (true) {
    const batch = (sessionId !== undefined ? db.query(sql).all(cursor, sessionId) : db.query(sql).all(cursor)) as
      { rowid: number; session_id: number; json: string; time: string }[];
    if (!batch.length) break;
    cursor = batch[batch.length - 1].rowid;
    for (const row of batch) {
      indexEvent(db, row.rowid, row.session_id, JSON.parse(row.json), row.time);
      changed++;
    }
    if (batch.length < 64) break;
  }
  return changed;
}

export function indexEvent(db: Database, id: number, sessionId: number, event: unknown, time: string) {
  const message = chatMessage(event);
  if (message && ['user', 'agent', 'report'].includes(message.kind) && 'text' in message && message.text)
    db.query('INSERT INTO message_search(rowid, text, session_id, time, event_id) VALUES (?, ?, ?, ?, ?)').run(id, message.text, sessionId, time, id);
}

// Check the source event even for rows already present in the search index.
export function recall(db: Database, sessionId: number, query: string, after = 0, personal?: boolean | number) {
  const words = query.slice(0, 500).match(/[\p{L}\p{N}_]+/gu);
  if (!words) return [];
  const statement = db.query(`SELECT message_search.rowid AS rowid, message_search.session_id AS session_id,
      message_search.time AS time, message_search.event_id AS event_id,
      snippet(message_search, 0, '', '', '…', 40) AS text
    FROM message_search
    WHERE message_search MATCH ? AND message_search.session_id = ? AND message_search.rowid > ?
    ORDER BY rank`);
  const result: { session_id: number; time: string; event_id: number; text: string }[] = [];
  for (const candidate of statement.iterate(words.map(word => `"${word}"`).join(' AND '), sessionId, after) as IterableIterator<any>) {
    const event = eventById(db, candidate.rowid);
    if (!event || event.session_id !== sessionId) throw new Error('Поиск ссылается на чужое или отсутствующее событие');
    const parsed = parseEventRow(event);
    if (personal !== undefined && parsed?.personalChat !== personal) continue;
    if (parsed && (parsed.summaryPilot === 1 || parsed.summaryPilot === true)) continue;
    result.push({ session_id: candidate.session_id, time: candidate.time, event_id: candidate.event_id, text: candidate.text });
    if (result.length >= 10) break;
  }
  return result;
}
