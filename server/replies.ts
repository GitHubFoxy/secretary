import type { Database } from 'bun:sqlite';
import { SECRETARY_ID } from './session-id';
import { agentAnswer } from './chat';
import { markdownText } from './speech-text';

export function unreadCounts(db: Database) {
  const rows = db.query('SELECT session_id, count(*) FROM secretary_replies WHERE seen = 0 GROUP BY session_id').values();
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
  const rows = db.query(`SELECT cursor, json FROM secretary_replies JOIN events ON events.rowid = cursor
    WHERE secretary_replies.session_id = ? AND seen = 0 AND cursor > ? AND cursor <= ? ORDER BY cursor LIMIT ?`).all(SECRETARY_ID, after, replyCursor, limit + 1) as {cursor: number; json: string}[];
  const items = rows.slice(0, limit).map(({cursor, json}) => ({
    cursor, text: markdownText(agentAnswer(JSON.parse(json))!),
  }));
  const hasMore = rows.length > limit;
  return { items, through: hasMore ? items.at(-1)!.cursor : replyCursor, hasMore };
}

// A visible chat can acknowledge the message while another device is waiting for its notification.
export async function publishUnread(db: Database, event: {type: 'secretary_reply'; cursor: number; text: string}, publish: (message: object) => void) {
  await Bun.sleep(750);
  if (db.query('SELECT 1 FROM secretary_replies WHERE cursor = ? AND session_id = ? AND seen = 0').get(event.cursor, SECRETARY_ID)) publish(event);
}
