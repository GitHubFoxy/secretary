import type {Database} from 'bun:sqlite';
import {SECRETARY_ID} from './session-id';

const clientReasons = ['shown','closed','suppressed','failed','duplicate','disabled'];

// A socket is not proof of display. Client reports are advisory only, never receipts.
export function recordNotice(db:Database, cursor:number, reason:string, device='host', client='') {
  try {
    db.run('INSERT INTO notification_log(cursor,at,device,client,reason) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM chat_replies WHERE cursor=?1)',
      [cursor,Date.now(),device,client,reason]);
  } catch {
    console.error('Notification diagnostics unavailable');
  }
}

function checked(db:Database, cmd:any) {
  if (cmd.id!==SECRETARY_ID || !Number.isSafeInteger(cmd.cursor) || cmd.cursor<=0 ||
      !db.query('SELECT 1 FROM chat_replies WHERE session_id=? AND cursor=?').get(SECRETARY_ID,cmd.cursor))
    throw Error('Ответ не найден');
}

export function clientNotice(db:Database, cmd:any, client:string) {
  checked(db,cmd);
  if (!['android','browser'].includes(cmd.device) || !clientReasons.includes(cmd.reason))
    throw Error('Неизвестный статус уведомления');
  recordNotice(db,cmd.cursor,cmd.reason,cmd.device,client);
}

export function noticeHistory(db:Database, cmd:any) {
  checked(db,cmd);
  const events=db.query('SELECT at,device,reason,client FROM notification_log WHERE cursor=? ORDER BY id DESC LIMIT 50')
    .all(cmd.cursor).reverse();
  return {events,seenAt:seenTime(db,cmd.cursor),delivery:'unknown'};
}

export function seenTime(db:Database,cursor:number) {
  return (db.query('SELECT seen_at FROM reply_times WHERE cursor=?').get(cursor) as {seen_at:number|null}|null)?.seen_at ?? null;
}

export function replyStates(db:Database,cursors:unknown) {
  if (!Array.isArray(cursors) || cursors.length>128 || cursors.some(c=>!Number.isSafeInteger(c)||c<=0))
    throw Error('Некорректные идентификаторы');
  const read=db.query('SELECT 1 FROM chat_replies WHERE cursor=? AND session_id=? AND seen=1');
  return {seen:[...new Set(cursors)].filter(c=>read.get(c,SECRETARY_ID))};
}

// Keep receipt metadata in the owner WebSocket projection, outside model transcripts.
export function receiptFields(db:Database, cursor:number|undefined, kind:string) {
  if (!cursor || (kind!=='agent' && kind!=='user')) return {};
  const row=db.query("SELECT time, json_extract(json,'$.savedAt') savedAt, json_extract(json,'$.queueId') q FROM events WHERE rowid=?")
    .get(cursor) as {time:string;savedAt:number|null;q:number|null}|null;
  if (!row) return {};
  const timeMs=Date.parse(row.time);
  return kind==='agent' ? {timeMs,seenAt:seenTime(db,cursor)}
    : {timeMs,savedAt:row.savedAt,acceptedAt:row.q ? timeMs : null};
}
