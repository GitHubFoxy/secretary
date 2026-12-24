import type { Database } from 'bun:sqlite';
import { eventById, hasEventArchive } from './event-archive';

const query = `WITH activity AS (
  SELECT e.rowid AS rid, e.session_id, e.time, e.json,
    json_extract(e.json, '$.type') AS type,
    json_extract(e.json, '$.message.content') AS message,
    CASE WHEN json_extract(e.json, '$.type') = 'result' AND NOT coalesce(json_extract(e.json, '$.is_error'), 0)
      THEN json_extract(e.json, '$.result')
      WHEN json_extract(e.json, '$.method') = 'item/completed' AND json_extract(e.json, '$.params.item.type') = 'agentMessage'
      THEN json_extract(e.json, '$.params.item.text') END AS answer
  FROM events e
  WHERE e.time >= ? AND e.time < ? AND json_valid(e.json)
), selected AS (
  SELECT *, row_number() OVER (PARTITION BY session_id ORDER BY CASE WHEN answer IS NOT NULL THEN 0 ELSE 1 END, rid DESC) AS rank
  FROM activity WHERE (type = 'user' AND typeof(message) = 'text' AND message != '') OR (answer IS NOT NULL AND answer != '' AND answer NOT LIKE 'NO_REPLY%')
)
SELECT s.id, s.name, s.folder, s.parent_id,
  (SELECT count(*) FROM activity a WHERE a.session_id = s.id AND a.type = 'user' AND a.message NOT LIKE '[report %') AS turns,
  x.time, CASE WHEN x.answer IS NOT NULL THEN 'answer' WHEN x.message LIKE '[report %' THEN 'report' ELSE 'user' END AS kind,
  substr(coalesce(x.answer, x.message), 1, 1000) AS text
FROM selected x JOIN sessions s ON s.id = x.session_id
WHERE x.answer IS NULL OR x.rid = (SELECT max(a.rid) FROM activity a WHERE a.session_id = x.session_id AND a.answer IS NOT NULL AND a.answer != '' AND a.answer NOT LIKE 'NO_REPLY%')
ORDER BY CASE WHEN x.answer IS NOT NULL THEN 0 ELSE 1 END, x.time DESC LIMIT 100`;

export function daySummary(db: Database, day: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Дата должна быть в формате YYYY-MM-DD');
  const bounds = db.query("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', ?, 'utc') AS start, strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+1 day', 'utc') AS end").get(day, day) as { start: string; end: string } | null;
  if (!bounds?.start || !bounds?.end) throw new Error('Некорректная дата');
  db.run('DROP VIEW IF EXISTS temp.events');
  db.run('DROP TABLE IF EXISTS temp.day_summary_events');
  db.run('CREATE TEMP TABLE day_summary_events (rowid INTEGER PRIMARY KEY, session_id INTEGER NOT NULL, json TEXT NOT NULL, time TEXT NOT NULL)');
  try {
    const insert = db.prepare('INSERT INTO temp.day_summary_events(rowid, session_id, json, time) VALUES (?, ?, ?, ?)');
    for (const row of db.query<{ rowid: number; session_id: number; json: string; time: string }, [string, string]>(
      'SELECT rowid, session_id, json, time FROM main.events WHERE time >= ? AND time < ? ORDER BY rowid'
    ).all(bounds.start, bounds.end)) insert.run(row.rowid, row.session_id, row.json, row.time);
    if (hasEventArchive(db)) {
      const archived = db.query<{ event_rowid: number }, [string, string]>(
        'SELECT event_rowid FROM event_archive_index WHERE time >= ? AND time < ? ORDER BY event_rowid'
      ).all(bounds.start, bounds.end);
      for (const item of archived) {
        const event = eventById(db, item.event_rowid);
        if (!event) throw new Error('Архив ссылается на отсутствующее событие');
        insert.run(event.rowid, event.session_id, event.json, event.time);
      }
    }
    db.run('CREATE TEMP VIEW events AS SELECT rowid, session_id, json, time FROM temp.day_summary_events');
    return db.query(query).all(bounds.start, bounds.end);
  } finally {
    db.run('DROP VIEW IF EXISTS temp.events');
    db.run('DROP TABLE IF EXISTS temp.day_summary_events');
  }
}
