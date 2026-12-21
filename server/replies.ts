import type { Database } from 'bun:sqlite';
import { agentAnswer } from './chat';
import { markdownText } from './speech-text';

export function replyHello(db: Database) {
  return db.query(`SELECT uuid AS replyHost,
    (SELECT coalesce(max(cursor), 0) FROM secretary_replies) AS replyCursor FROM reply_host`).get() as
    { replyHost: string; replyCursor: number };
}

export function replies(db: Database, after: number) {
  if (!Number.isSafeInteger(after) || after < 0) throw new Error('Некорректный after');
  const { replyCursor } = replyHello(db);
  if (after > replyCursor) throw new Error('after превышает последний курсор ответа');
  const limit = 10;
  const rows = db.query(`SELECT cursor, json FROM secretary_replies JOIN events ON events.rowid = cursor
    WHERE seen = 0 AND cursor > ? AND cursor <= ? ORDER BY cursor LIMIT ?`).all(after, replyCursor, limit + 1) as {cursor: number; json: string}[];
  const items = rows.slice(0, limit).map(({cursor, json}) => ({
    cursor, text: markdownText(agentAnswer(JSON.parse(json))!),
  }));
  const hasMore = rows.length > limit;
  return { items, through: hasMore ? items.at(-1)!.cursor : replyCursor, hasMore };
}

// A visible chat can acknowledge the message while another device is waiting for its notification.
export async function publishUnread(db: Database, event: {type: 'secretary_reply'; cursor: number; text: string}, publish: (message: object) => void) {
  await Bun.sleep(750);
  if (db.query('SELECT 1 FROM secretary_replies WHERE cursor = ? AND seen = 0').get(event.cursor)) publish(event);
}
