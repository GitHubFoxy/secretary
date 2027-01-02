import {eventById,eventRows,parseEventRow} from './event-archive';
import {recordNotice} from './notification-log';
import type { Database } from 'bun:sqlite';
import { SECRETARY_ID } from './session-id';
import { agentAnswer, ownerReplyText, standardFinal } from './chat';
import { markdownText } from './speech-text';

function experimental(db:Database) {
  return !!db.query("SELECT 1 FROM owner_settings WHERE name='experimentalMode' AND enabled=1").get();
}


function visible(event:any, mode:'standard'|'legacy'|'tool') {
  if (mode === 'legacy' && event?.type !== 'owner_reply') return;
  if (event?.summaryPilot || event?.liveTranscript) return;
  if (mode==='standard' && event?.type==='owner_reply' && !event.voice && !event.service &&
      ['intro','failure'].includes(event.replySource)) {
    const text=ownerReplyText(event.text);
    return text ? {text:markdownText(text),tool:false} : undefined;
  }
  if (!event || event.service || event.voice || event.callId != null || event.delegationIntro ||
      event.internalAnswer || event.report || event.reportId || event.is_error || event.parent_tool_use_id) return;
  const tool = event.type === 'owner_reply' && event.replySource === 'tool';
  if (!tool && (mode==='tool' || event.replySource !== undefined)) return;
  const source = ownerReplyText(agentAnswer(event));
  if (!source) return;
  const text = markdownText(source);
  if (!text || /^(?:NO_REPLY|\[report #)/u.test(text)) return;
  return {text,tool};
}

function readEvent(db:Database,cursor:number) {
  const row = eventById(db,cursor);
  if (!row) throw new Error('Ответ для курсора не найден');
  if (row.session_id !== SECRETARY_ID) throw new Error('Ответ принадлежит другой сессии');
  return parseEventRow(row);
}

function legacyThrough(db:Database) {
  return experimental(db) ? migrationBoundary(db) : null;
}

function migrationBoundary(db: Database) {
  return Number(db.query('SELECT through_cursor FROM owner_chat_migration WHERE id=1').values()[0]?.[0] ?? 0);
}

function registered(event:any,cursor:number, legacy:number|null) {
  if (legacy === null) return visible(event,'standard');
  if (cursor <= legacy) return visible(event,'legacy');
  return visible(event,standardFinal(event) ? 'standard' : 'tool');
}

function *unread(db:Database,after:number,through:number) {
  const legacy = legacyThrough(db);
  const boundary = legacy ?? migrationBoundary(db);
  // Filter before counting page slots. The watermark still covers hidden rows.
  using rows = db.prepare<{cursor:number},[number,number,number]>(`
    SELECT cursor FROM chat_replies r
    WHERE r.session_id=? AND seen=0 AND cursor>? AND cursor<=? ORDER BY cursor`);
  for (const {cursor} of rows.iterate(SECRETARY_ID,after,through)) {
    const event = readEvent(db,cursor);
    const reply = registered(event,cursor,legacy);
    if (reply) yield {cursor,...reply,confirmed:!reply.tool && (cursor<=boundary ? !!visible(event,'legacy') : standardFinal(event))};
  }
}

// Event cursors are immutable. Keep only the visibility bit for currently
// unread replies, so each read receipt need not reparse the entire backlog.
const counted = new WeakMap<Database,{legacy:number|null; bits:Map<number,boolean>}>();

export function unreadCounts(db: Database) {
  const rows = db.query('SELECT session_id, count(*) FROM chat_replies WHERE seen=0 AND session_id<>? GROUP BY session_id').values(SECRETARY_ID);
  const counts = Object.fromEntries(rows);
  const legacy = legacyThrough(db);
  const cache = counted.get(db);
  const previous = cache?.legacy === legacy ? cache.bits : undefined;
  const current = new Map<number,boolean>();
  let count=0;
  for (const {cursor} of db.query<{cursor:number},[number]>('SELECT cursor FROM chat_replies WHERE session_id=? AND seen=0').all(SECRETARY_ID)) {
    const allowed = previous?.get(cursor) ?? !!registered(readEvent(db,cursor),cursor,legacy);
    current.set(cursor,allowed);
    if (allowed) count++;
  }
  if (!db.inTransaction) counted.set(db,{legacy,bits:current});
  if (count) counts[SECRETARY_ID]=count;
  return {type:'unreadCounts' as const,counts};
}

export function replyHello(db: Database) {
  return db.query(`SELECT uuid AS replyHost,
    (SELECT coalesce(max(cursor), 0) FROM secretary_replies WHERE session_id = ?) AS replyCursor FROM reply_host`).get(SECRETARY_ID) as
    { replyHost: string; replyCursor: number };
}

function replyItem({cursor,text,tool,confirmed}:{cursor:number;text:string;tool:boolean;confirmed:boolean}) {
  return {cursor,text,...(tool ? {replySource:'tool'} : confirmed ? {confirmed:true} : {})};
}

export function replies(db: Database, after: number, through?:number) {
  if (!Number.isSafeInteger(after) || after < 0) throw new Error('Некорректный after');
  const replyCursor = through ?? replyHello(db).replyCursor;
  if (after > replyCursor) throw new Error('after превышает последний курсор ответа');
  const limit = 10;
  const items = [];
  let hasMore = false;
  for (const row of unread(db,after,replyCursor)) {
    if (items.length === limit) { hasMore=true; break; }
    items.push(replyItem(row));
  }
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

// Only the live broadcast is shared. Catch-up stays independent per device.
const broadcasts = new WeakMap<Database,Set<number>>();

// A visible chat can acknowledge the message while another device is waiting for its notification.
export async function publishUnread(db: Database, event: {type: 'secretary_reply'; cursor: number; text: string}, publish: (message: object) => void, queuedAt = performance.now()) {
  // The read window runs concurrently for the whole batch, even though sends are ordered.
  const remaining = visibilityWindow - (performance.now() - queuedAt);
  if (remaining > 0) await Bun.sleep(remaining);
  const item = unreadReply(db,event.cursor);
  if (item) {
    let sent = broadcasts.get(db);
    if (!sent) broadcasts.set(db,sent=new Set());
    if (sent.has(event.cursor)) return;
    try {
      publish({type:'secretary_reply',...item});
      sent.add(event.cursor);
      if (sent.size>256) sent.delete(sent.values().next().value!);
      recordNotice(db,event.cursor,'published');
    }
    catch (error) { recordNotice(db,event.cursor,'failed'); throw error; }
  } else recordNotice(db,event.cursor,'suppressed');
}

// A final event alone is not proof that the harness accepted and completed the turn.
export function restoreReplies(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS owner_reply_outbox (
    id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, running INTEGER, text TEXT, cursor INTEGER UNIQUE, CHECK ((text IS NULL) != (cursor IS NULL))
  );
  CREATE INDEX IF NOT EXISTS owner_reply_running ON owner_reply_outbox(running);
  CREATE TABLE IF NOT EXISTS owner_reply_intents (
    id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, running INTEGER, text TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS owner_reply_retry (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), deadline INTEGER NOT NULL, delay INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS forget_owner_reply AFTER DELETE ON events BEGIN
    DELETE FROM owner_reply_outbox WHERE cursor=OLD.rowid;
  END;
  CREATE TABLE IF NOT EXISTS confirmed_replies (
    cursor INTEGER PRIMARY KEY, session_id INTEGER NOT NULL, seen INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS delete_confirmed_reply AFTER DELETE ON events BEGIN
    DELETE FROM confirmed_replies WHERE cursor = OLD.rowid;
  END`);
  db.transaction(()=>{
    for(const table of ['owner_reply_outbox','owner_reply_intents']) {
      if(db.query("SELECT 1 FROM pragma_table_info(?) WHERE name='seq'").get(table)) continue;
      db.run(`ALTER TABLE ${table} ADD COLUMN seq INTEGER`);
      db.run(`UPDATE ${table} SET seq=rowid+(SELECT coalesce(max(seq),0) FROM owner_reply_outbox)`);
      db.run(`CREATE UNIQUE INDEX ${table}_order ON ${table}(seq)`);
    }
  })();
  if (!db.query("SELECT 1 FROM pragma_table_info('confirmed_replies') WHERE name='seen_at'").get())
    db.run('ALTER TABLE confirmed_replies ADD COLUMN seen_at INTEGER');
  flushReplies(db);
}

type Reply = {cursor: number; sessionId: number; seen: boolean; seenAt?: number; standardTurn?: boolean};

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
    if (direct && registerable(db,direct)) {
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
  for (const row of unread(db,cursor-1,cursor)) return replyItem(row);
  return null;
}

function registerable(db:Database,{cursor,sessionId,standardTurn}:Reply) {
  if (sessionId !== SECRETARY_ID) return true;
  if (db.query('SELECT 1 FROM secretary_replies WHERE cursor=?').get(cursor)) return false;
  const event = readEvent(db,cursor);
  const strict = !standardTurn && experimental(db);
  const reply = visible(event,strict?'tool':'standard');
  if (!reply?.tool) return !!reply;
  // Do not collapse identical answers to separate requests.
  const registered = db.query('SELECT 1 FROM secretary_replies WHERE session_id=? AND cursor=?');
  for (const row of eventRows(db,sessionId,{order:'desc', beforeRowid:cursor, types:['user','status','owner_reply']})) {
    const earlier = parseEventRow(row);
    if (earlier.type !== 'owner_reply') break;
    if (earlier.replySource === 'tool' && earlier.text?.trim() === event.text.trim() && registered.get(sessionId,row.rowid)) return false;
  }
  return true;
}

export function confirmReply(db: Database, reply: Reply) {
  if (!registerable(db,reply)) return flushReplies(db);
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
