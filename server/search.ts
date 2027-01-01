import type { Database } from 'bun:sqlite';
import { chatMessage } from './chat';

const projectionVersion = 3;

export function prepareSearch(db: Database) {
  db.run("CREATE VIRTUAL TABLE IF NOT EXISTS message_search USING fts5(text, session_id UNINDEXED, time UNINDEXED, event_id UNINDEXED)");
  db.run('CREATE TABLE IF NOT EXISTS search_projection (version INTEGER NOT NULL)');
  db.transaction(() => {
    const version = db.query('SELECT version FROM search_projection').get() as {version: number} | null;
    if (version?.version !== projectionVersion) {
      db.run('DROP TRIGGER IF EXISTS events_search_delete');
      db.run('DELETE FROM message_search');
      db.run('DELETE FROM search_projection');
      db.query('INSERT INTO search_projection VALUES (?)').run(projectionVersion);
    }
    // The FTS primary key equals the event rowid; deleting one event is a keyed lookup.
    db.run(`CREATE TRIGGER IF NOT EXISTS events_search_delete AFTER DELETE ON events BEGIN
      DELETE FROM message_search WHERE rowid = OLD.rowid;
    END`);
    // Keep only one raw event in memory. Finish each FTS lookup before writing to the index.
    const existing = db.query('SELECT 1 FROM message_search WHERE rowid = ?');
    using rows = db.prepare<{ rowid: number; session_id: number; json: string; time: string }, []>(
      'SELECT rowid, session_id, json, time FROM events');
    for (const row of rows.iterate()) {
      if (!existing.get(row.rowid)) indexEvent(db, row.rowid, row.session_id, JSON.parse(row.json), row.time);
    }
  })();
}

export function indexEvent(db: Database, id: number, sessionId: number, event: unknown, time: string) {
  const message = chatMessage(event);
  if (message && ['user', 'agent', 'report'].includes(message.kind) && 'text' in message && message.text)
    db.query('INSERT INTO message_search(rowid, text, session_id, time, event_id) VALUES (?, ?, ?, ?, ?)').run(id, message.text, sessionId, time, id);
}

// Check the source event even for rows already present in the search index.
export const outsideSummaryPilot = "json_extract(events.json, '$.summaryPilot') IS NOT 1";

export function recall(db: Database, sessionId: number, query: string, after = 0, personal?:boolean | number) {
  const words = query.slice(0, 500).match(/[\p{L}\p{N}_]+/gu);
  if (!words) return [];
  return db.query(`
    SELECT message_search.session_id, message_search.time, event_id, snippet(message_search, 0, '', '', '…', 40) AS text
    FROM message_search JOIN events ON events.rowid = message_search.rowid
    WHERE message_search MATCH ? AND message_search.session_id = ? AND message_search.rowid > ?
      AND ${outsideSummaryPilot}
      AND (? IS NULL OR json_extract(events.json,'$.personalChat')=?)
    ORDER BY rank LIMIT 10
  `).all(words.map(word => `"${word}"`).join(' AND '), sessionId, after, personal == null ? null : Number(personal), Number(personal ?? false));
}
