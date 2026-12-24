import type { Database } from 'bun:sqlite';
import { SECRETARY_ID } from './session-id';
import { agentAnswer } from './chat';
import { markdownText } from './speech-text';
import { eventById, eventsByRowids } from './event-archive';

export function unreadCounts(db: Database) {
  const rows = db.query('SELECT session_id, count(*) FROM chat_replies WHERE seen = 0 GROUP BY session_id').values();
  return { type: 'unreadCounts' as const, counts: Object.fromEntries(rows) };
}

export function replyHello(db: Database) {
  return db.query(`SELECT uuid AS replyHost,
    (SELECT coalesce(max(cursor), 0) FROM secretary_replies WHERE session_id = ?) AS replyCursor FROM reply_host`).get(SECRETARY_ID) as
    { replyHost: string; replyCursor: number };
}

function replyItem({cursor, json}: {cursor: number; json: string}) {
  return {cursor, text: markdownText(agentAnswer(JSON.parse(json))!)};
}

export function replies(db: Database, after: number) {
  if (!Number.isSafeInteger(after) || after < 0) throw new Error('Некорректный after');
  const { replyCursor } = replyHello(db);
  if (after > replyCursor) throw new Error('after превышает последний курсор ответа');
  const limit = 10;
  const items: { cursor: number; text: string }[] = [];
  let through = after;
  let hasMore = false;
  let finished = false;
  let cursor = after;
  while (!finished && items.length < limit) {
    const batchSize = Math.max(1, Math.min(64, limit - items.length + 1));
    const batch = db.query<{ cursor: number }, [number, number, number]>(
      `SELECT cursor FROM chat_replies
       WHERE chat_replies.session_id = ? AND seen = 0 AND cursor > ? AND cursor <= ? ORDER BY cursor LIMIT ?`
    ).all(SECRETARY_ID, cursor, replyCursor, batchSize);
    if (!batch.length) { finished = true; break; }
    const events = eventsByRowids(db, batch.map(item => item.cursor));
    for (const item of batch) {
      cursor = item.cursor;
      const event = events.get(item.cursor);
      if (!event) throw new Error('Ответ для курсора не найден');
      if (event.session_id !== SECRETARY_ID) throw new Error('Ответ принадлежит другой сессии');
      if (items.length >= limit) {
        hasMore = true;
        finished = true;
        break;
      }
      items.push(replyItem({ cursor: item.cursor, json: event.json }));
      through = item.cursor;
    }
    if (finished) break;
    if (batch.length < batchSize) finished = true;
  }
  if (!hasMore && items.length === limit) {
    const next = db.query<{ cursor: number }, [number, number, number]>(
      `SELECT cursor FROM chat_replies
       WHERE chat_replies.session_id = ? AND seen = 0 AND cursor > ? AND cursor <= ? ORDER BY cursor LIMIT 1`
    ).get(SECRETARY_ID, through, replyCursor);
    if (next) hasMore = true;
  }
  return { items, through: hasMore ? through : replyCursor, hasMore };
}

// A visible chat can acknowledge the message while another device is waiting for its notification.
export async function publishUnread(db: Database, event: {type: 'secretary_reply'; cursor: number; text: string}, publish: (message: object) => void, queuedAt = performance.now()) {
  // The read window runs concurrently for the whole batch, even though sends are ordered.
  const remaining = 750 - (performance.now() - queuedAt);
  if (remaining > 0) await Bun.sleep(remaining);
  if (db.query('SELECT 1 FROM chat_replies WHERE cursor = ? AND session_id = ? AND seen = 0').get(event.cursor, SECRETARY_ID)) return publish(event);
}

// A final event alone is not proof that the harness accepted and completed the turn.
export function restoreReplies(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS confirmed_replies (
    cursor INTEGER PRIMARY KEY, session_id INTEGER NOT NULL, seen INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS delete_confirmed_reply AFTER DELETE ON events BEGIN
    DELETE FROM confirmed_replies WHERE cursor = OLD.rowid;
  END`);
  flushReplies(db);
}

type Reply = {cursor: number; sessionId: number; seen: boolean};

export function flushReplies(db: Database, direct?: Reply) {
  return db.transaction(() => {
    const registered = db.query(`INSERT INTO secretary_replies (cursor, session_id, seen)
      SELECT cursor, session_id, seen FROM confirmed_replies WHERE true
      ON CONFLICT(cursor) DO UPDATE SET seen = max(seen, excluded.seen)
      RETURNING cursor, session_id AS sessionId, seen`).all() as
      {cursor: number; sessionId: number; seen: number}[];
    if (db.query('DELETE FROM confirmed_replies').run().changes !== registered.length)
      throw new Error('Не удалось зарегистрировать все ответы');
    if (direct) {
      const {cursor, sessionId, seen} = direct;
      const saved = db.query('INSERT INTO secretary_replies (cursor, session_id, seen) VALUES (?, ?, ?)').run(cursor, sessionId, Number(seen));
      if (!saved.changes) throw new Error('Не удалось зарегистрировать ответ');
      registered.push({cursor, sessionId, seen:Number(seen)});
    }
    // SQLite does not guarantee RETURNING order. Clients advance their cursor on each notification.
    return registered.sort((a, b) => a.cursor - b.cursor);
  })();
}

export function unreadReply(db: Database, cursor: number) {
  const row = db.query(`SELECT cursor FROM chat_replies
    WHERE chat_replies.session_id = ? AND cursor = ? AND seen = 0`).get(SECRETARY_ID, cursor) as {cursor:number} | null;
  if (!row) return null;
  const event = eventById(db, row.cursor);
  if (!event) throw new Error('Ответ для курсора не найден');
  if (event.session_id !== SECRETARY_ID) throw new Error('Ответ принадлежит другой сессии');
  return replyItem({cursor: row.cursor, json: event.json});
}

export function confirmReply(db: Database, reply: Reply) {
  const {cursor, sessionId, seen} = reply;
  try {
    // Roll back even a trigger's RAISE(FAIL) before trying the delivery log directly.
    db.transaction(() => {
      const saved = db.query('INSERT INTO confirmed_replies (cursor, session_id, seen) VALUES (?, ?, ?)').run(cursor, sessionId, Number(seen));
      if (!saved.changes) throw new Error('Не удалось сохранить подтверждение ответа');
    })();
  } catch (error) {
    console.error('Reply checkpoint failed', error);
    return flushReplies(db, reply);
  }
  return flushReplies(db);
}
