import {recordNotice} from './notification-log';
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

function replyItem({cursor, json}: {cursor: number; json: string}) {
  return {cursor, text: markdownText(agentAnswer(JSON.parse(json))!)};
}

export function replies(db: Database, after: number, through?:number) {
  if (!Number.isSafeInteger(after) || after < 0) throw new Error('Некорректный after');
  const replyCursor = through ?? replyHello(db).replyCursor;
  if (after > replyCursor) throw new Error('after превышает последний курсор ответа');
  const limit = 10;
  const rows = db.query(`SELECT cursor, json FROM chat_replies JOIN events ON events.rowid = cursor
    WHERE chat_replies.session_id = ? AND seen = 0 AND cursor > ? AND cursor <= ? ORDER BY cursor LIMIT ?`).all(SECRETARY_ID, after, replyCursor, limit + 1) as {cursor: number; json: string}[];
  const items = rows.slice(0, limit).map(replyItem);
  const hasMore = rows.length > limit;
  return { items, through: hasMore ? items.at(-1)!.cursor : replyCursor, hasMore };
}

const visibilityWindow = 750;

// Bound the page before waiting. A newer reply must get its own visibility window.
export async function catchUp(db:Database,after:number,client:string) {
  const page=replies(db,after);
  if (!page.items.length) return page;
  const stamp=db.query('SELECT registered_at FROM reply_times WHERE cursor=?');
  const latest=Math.max(...page.items.map(({cursor})=>Number(stamp.values(cursor)[0]?.[0] ?? 0)));
  const remaining=Math.min(visibilityWindow, latest+visibilityWindow-Date.now());
  if (remaining>0) await Bun.sleep(remaining);
  const updated=replies(db,after,page.through);
  updated.hasMore ||= page.hasMore || replyHello(db).replyCursor>page.through;
  const live=new Set(updated.items.map(item=>item.cursor));
  for (const {cursor} of page.items) recordNotice(db,cursor,live.has(cursor)?'catchUp':'suppressed','host',client);
  return updated;
}

// A visible chat can acknowledge the message while another device is waiting for its notification.
export async function publishUnread(db: Database, event: {type: 'secretary_reply'; cursor: number; text: string}, publish: (message: object) => void, queuedAt = performance.now()) {
  // The read window runs concurrently for the whole batch, even though sends are ordered.
  const remaining = visibilityWindow - (performance.now() - queuedAt);
  if (remaining > 0) await Bun.sleep(remaining);
  if (db.query('SELECT 1 FROM chat_replies WHERE cursor = ? AND session_id = ? AND seen = 0').get(event.cursor, SECRETARY_ID)) {
    try { publish(event); recordNotice(db,event.cursor,'published'); }
    catch (error) { recordNotice(db,event.cursor,'failed'); throw error; }
  } else recordNotice(db,event.cursor,'suppressed');
}

// A final event alone is not proof that the harness accepted and completed the turn.
export function restoreReplies(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS confirmed_replies (
    cursor INTEGER PRIMARY KEY, session_id INTEGER NOT NULL, seen INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS delete_confirmed_reply AFTER DELETE ON events BEGIN
    DELETE FROM confirmed_replies WHERE cursor = OLD.rowid;
  END`);
  if (!db.query("SELECT 1 FROM pragma_table_info('confirmed_replies') WHERE name='seen_at'").get())
    db.run('ALTER TABLE confirmed_replies ADD COLUMN seen_at INTEGER');
  flushReplies(db);
}

type Reply = {cursor: number; sessionId: number; seen: boolean; seenAt?: number};

export function flushReplies(db: Database, direct?: Reply) {
  return db.transaction(() => {
    const registered = db.query(`INSERT INTO secretary_replies (cursor, session_id, seen)
      SELECT cursor, session_id, seen FROM confirmed_replies WHERE true
      ON CONFLICT(cursor) DO UPDATE SET seen = max(seen, excluded.seen)
      RETURNING cursor, session_id AS sessionId, seen`).all() as
      {cursor: number; sessionId: number; seen: number}[];
    db.run(`UPDATE reply_times SET seen_at=c.seen_at FROM confirmed_replies c
      WHERE reply_times.cursor=c.cursor AND c.seen_at IS NOT NULL`);
    if (db.query('DELETE FROM confirmed_replies').run().changes !== registered.length)
      throw new Error('Не удалось зарегистрировать все ответы');
    if (direct) {
      const {cursor, sessionId, seen} = direct;
      const saved = db.query('INSERT INTO secretary_replies (cursor, session_id, seen) VALUES (?, ?, ?)').run(cursor, sessionId, Number(seen));
      if (!saved.changes) throw new Error('Не удалось зарегистрировать ответ');
      if (direct.seenAt != null) db.run('UPDATE reply_times SET seen_at=? WHERE cursor=?',[direct.seenAt,cursor]);
      registered.push({cursor, sessionId, seen:Number(seen)});
    }
    // SQLite does not guarantee RETURNING order. Clients advance their cursor on each notification.
    return registered.sort((a, b) => a.cursor - b.cursor);
  })();
}

export function unreadReply(db: Database, cursor: number) {
  const row = db.query(`SELECT cursor, json FROM chat_replies JOIN events ON events.rowid = cursor
    WHERE chat_replies.session_id = ? AND cursor = ? AND seen = 0`).get(SECRETARY_ID, cursor) as {cursor:number; json:string} | null;
  return row && replyItem(row);
}

export function confirmReply(db: Database, reply: Reply) {
  const {cursor, sessionId, seen} = reply;
  try {
    // Roll back even a trigger's RAISE(FAIL) before trying the delivery log directly.
    db.transaction(() => {
      const saved = db.query('INSERT INTO confirmed_replies (cursor, session_id, seen, seen_at) VALUES (?, ?, ?, ?)').run(cursor, sessionId, Number(seen), reply.seenAt ?? null);
      if (!saved.changes) throw new Error('Не удалось сохранить подтверждение ответа');
    })();
  } catch (error) {
    console.error('Reply checkpoint failed', error);
    return flushReplies(db, reply);
  }
  return flushReplies(db);
}
