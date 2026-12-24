import type { Database } from 'bun:sqlite';
import { chatMessage } from './chat';
import { eventRows, eventSessionIds, hasEventArchive } from './event-archive';

const projectionVersion = 3;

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
    const archivedVersion = archiveSearchVersion(db);
    const rebuild = !row || row.version !== projectionVersion || (archived && archivedVersion !== projectionVersion);
    const maxLive = (db.query('SELECT coalesce(max(rowid), 0) AS id FROM events').get() as { id: number }).id;
    if (rebuild) {
      db.run('DROP TRIGGER IF EXISTS events_search_delete');
      db.run('DELETE FROM message_search');
      db.run('DELETE FROM search_projection');
      db.query('INSERT INTO search_projection(version, scanned_through) VALUES (?, ?)').run(projectionVersion, maxLive);
      for (const sessionId of eventSessionIds(db)) for (const event of eventRows(db, sessionId))
        indexEvent(db, event.rowid, event.session_id, JSON.parse(event.json), event.time);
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
          WHERE rowid > ? AND rowid <= ?
            AND ((json_extract(json, '$.type') IN ('user','owner_reply','result','opencode_result','agy_result','agent_files'))
            OR (json_extract(json, '$.method') = 'item/completed' AND json_extract(json, '$.params.item.type') = 'agentMessage'))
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

export function indexEvent(db: Database, id: number, sessionId: number, event: unknown, time: string) {
  const message = chatMessage(event);
  if (message && ['user', 'agent', 'report'].includes(message.kind) && 'text' in message && message.text)
    db.query('INSERT INTO message_search(rowid, text, session_id, time, event_id) VALUES (?, ?, ?, ?, ?)').run(id, message.text, sessionId, time, id);
}

// Check the source event even for rows already present in the search index.
export const outsideSummaryPilot = "json_extract(events.json, '$.summaryPilot') IS NOT 1";

export function recall(db: Database, sessionId: number, query: string, after = 0) {
  const words = query.slice(0, 500).match(/[\p{L}\p{N}_]+/gu);
  if (!words) return [];
  const archived = hasEventArchive(db);
  const archiveMatch = archived ? ` OR EXISTS (
      SELECT 1 FROM event_archive_index a WHERE a.event_rowid = message_search.rowid
        AND a.session_id = message_search.session_id AND a.summary_pilot = 0
    )` : '';
  return db.query(`
    SELECT message_search.session_id, message_search.time, event_id, snippet(message_search, 0, '', '', '…', 40) AS text
    FROM message_search
    WHERE message_search MATCH ? AND message_search.session_id = ? AND message_search.rowid > ?
      AND (
        EXISTS (SELECT 1 FROM events e WHERE e.rowid = message_search.rowid
          AND e.session_id = message_search.session_id AND json_extract(e.json, '$.summaryPilot') IS NOT 1)
        ${archiveMatch}
      )
    ORDER BY rank LIMIT 10
  `).all(words.map(word => `"${word}"`).join(' AND '), sessionId, after);
}
