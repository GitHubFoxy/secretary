import type { Database } from 'bun:sqlite';
import { SECRETARY_ID } from './session-id';
import { agentAnswer } from './chat';
import { markdownText } from './speech-text';

export function unreadCounts(db: Database) {
  const rows = db.query('SELECT session_id, count(*) FROM chat_replies WHERE seen = 0 GROUP BY session_id').values();
  return { type: 'unreadCounts' as const, counts: Object.fromEntries(rows) };
}

export function replyHello(db: Database) {
  return db.query(`SELECT uuid AS replyHost,
    (SELECT coalesce(max(cursor), 0) FROM secretary_replies WHERE session_id = ?) AS replyCursor FROM reply_host`).get(SECRETARY_ID) as
    { replyHost: string; replyCursor: number };
}

export function replies(db: Database, after: number) {
  if (!Number.isSafeInteger(after) || after < 0) throw new Error('Некорректный after');
  const { replyCursor } = replyHello(db);
  if (after > replyCursor) throw new Error('after превышает последний курсор ответа');
  const limit = 10;
  const rows = db.query(`SELECT cursor, json FROM chat_replies JOIN events ON events.rowid = cursor
    WHERE chat_replies.session_id = ? AND seen = 0 AND cursor > ? AND cursor <= ? ORDER BY cursor LIMIT ?`).all(SECRETARY_ID, after, replyCursor, limit + 1) as {cursor: number; json: string}[];
  const items = rows.slice(0, limit).map(({cursor, json}) => ({
    cursor, text: markdownText(agentAnswer(JSON.parse(json))!),
  }));
  const hasMore = rows.length > limit;
  return { items, through: hasMore ? items.at(-1)!.cursor : replyCursor, hasMore };
}

// A visible chat can acknowledge the message while another device is waiting for its notification.
export async function publishUnread(db: Database, event: {type: 'secretary_reply'; cursor: number; text: string}, publish: (message: object) => void) {
  await Bun.sleep(750);
  if (db.query('SELECT 1 FROM chat_replies WHERE cursor = ? AND session_id = ? AND seen = 0').get(event.cursor, SECRETARY_ID)) publish(event);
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

function flushReplies(db: Database) {
  db.transaction(() => {
    const inserted = db.query(`INSERT INTO secretary_replies (cursor, session_id, seen)
      SELECT cursor, session_id, seen FROM confirmed_replies WHERE true
      ON CONFLICT(cursor) DO UPDATE SET seen = max(seen, excluded.seen)`).run();
    const removed = db.query('DELETE FROM confirmed_replies').run();
    if (inserted.changes !== removed.changes) throw new Error('Не удалось зарегистрировать все ответы');
  })();
}

export function confirmReply(db: Database, sessionId: number, cursor: number, seen: boolean) {
  // Commit separately so a failed insert or a restart can be retried on load.
  const saved = db.query('INSERT INTO confirmed_replies (cursor, session_id, seen) VALUES (?, ?, ?)').run(cursor, sessionId, Number(seen));
  if (!saved.changes) throw new Error('Не удалось сохранить подтверждение ответа');
  flushReplies(db);
}
