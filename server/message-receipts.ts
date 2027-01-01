import type { Database } from 'bun:sqlite';
// Both startup consumers must join on the Session as well as the queue id.
export const pendingWithReceipts = `(
  SELECT p.*, r.id AS clientMessageId
  FROM pending_messages p LEFT JOIN message_receipts r
    ON r.session_id = p.session_id AND r.pending_id = p.id
)`;

function lookup(db: Database, id: string) {
  return db.query<{session: number; digest: string; queueId: number | null}, [string]>(
    'SELECT session_id AS session, digest, pending_id AS queueId FROM message_receipts WHERE id = ?'
  ).get(id);
}

export function messageIdUsed(db: Database, id: string) {
  return !!lookup(db, id);
}

// undefined = absent here, null = legacy proof without a queue identity.
export function receivedQueueId(db: Database, session: number, id: string) {
  const saved = lookup(db, id);
  return saved?.session === session ? saved.queueId : undefined;
}

// Older history may predate the ID-to-queue mapping. Its presence still
// rules out sending another copy, even when execution remains unknown.
export function receivedMessage(db: Database, session: number, id: string) {
  if (receivedQueueId(db,session,id) !== undefined) return true;
  return !!db.query(`SELECT 1 FROM events WHERE session_id=? AND instr(json,'"clientMessageId"')>0
    AND json_valid(json) AND json_extract(json,'$.clientMessageId')=?
    AND json_extract(json,'$.type') IN ('user','delivery_uncertain','cancelled') LIMIT 1`).get(session,id);
}

export function forgetReceipts(db: Database, session: number) {
  db.run('DELETE FROM message_receipts WHERE session_id = ?', [session]);
}

export type Creation = { key: string; bind(session: number): void };

export function creationReserved(db: Database, key: string) {
  return !!db.query('SELECT 1 FROM mcp_creations WHERE id = ?').get(key);
}

export function prepareReceipt(db: Database, session: number, id: string, digest: string, creation?: Creation) {
  const saved = lookup(db, id);
  if (saved) {
    if (saved.session !== session || saved.digest !== digest) throw new Error('id сообщения уже использован для другой отправки');
    return { replay: true as const, queueId: saved.queueId };
  }
  return {
    replay: false as const,
    commit(queueId: number | null) {
      // Only the reservation holder can commit the first message of this creation.
      if (creation) {
        if (creation.key !== id) throw new Error('Неверный резерв создания');
        creation.bind(session);
      } else if (creationReserved(db, id)) {
        throw new Error('clientMessageId уже использован для создания');
      }
      db.run('INSERT INTO message_receipts (id, session_id, digest, pending_id) VALUES (?, ?, ?, ?)', [id, session, digest, queueId]);
    },
  };
}
