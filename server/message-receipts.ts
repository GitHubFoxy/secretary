import { createHash } from 'node:crypto';
import { eventById, messageProofs, parseEventRow } from './event-archive';
import type { Database } from 'bun:sqlite';
import type { FileAttachment } from './files';
import type { Image } from './images';
import { SECRETARY_ID } from './session-id';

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
  for (const event of messageProofs(db,session,id)) {
    if (['user','delivery_uncertain','cancelled'].includes(event.type)) return true;
  }
  return false;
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

export function messageDigest(text: string, images: Image[], files: FileAttachment[], immediate: boolean, voice: boolean, ...metadata: unknown[]) {
  return createHash('sha256').update(JSON.stringify([text, images, files, immediate, voice, ...metadata])).digest('hex');
}

// Only the Owner's chat send accepts photos. The cancellation alone no longer
// carries immediate, voice or the original assignment. Verify the stored intent.
// Video frames may be missing from the client's cached history.
export function cancelledPhotoRetry(db: Database, session: number, event: any) {
  if (event.type !== 'cancelled' || typeof event.clientMessageId !== 'string' || event.plainMessage !== true ||
      (event.mode !== undefined && !['steer','follow_up'].includes(event.mode)) || event.summaryPilot || event.reportId || event.batchId || event.assignmentId ||
      event.report || event.system || event.callId || !Number.isSafeInteger(event.queueId) ||
      !Array.isArray(event.images) || !event.images.length ||
      event.images.some((image: Image) => !image?.data || image.video)) return;
  // Only Secretary records Owner requests. A tracked step from a parent
  // (send, report, etc.) must never become an Owner message in a Specialist chat.
  // A busy chat adds a routing mode after hashing. Verify its provenance before
  // treating the cancellation as a retryable direct upload.
  if (event.mode && session !== SECRETARY_ID && event.personalChat !== true) return;
  const receipt = db.query<{digest:string; input:number|null}, [string,number,number,number]>(`
    SELECT r.digest, s.input
    FROM message_receipts r LEFT JOIN request_steps s ON s.id=r.pending_id
    WHERE r.id=? AND r.session_id=? AND r.pending_id=?
      AND ((s.session=r.session_id AND s.kind='request' AND s.state='cancelled')
        OR (r.session_id<>? AND s.id IS NULL))
  `).get(event.clientMessageId, session, event.queueId, SECRETARY_ID);
  if (session === SECRETARY_ID && receipt) {
    const source = receipt.input == null ? null : eventById(db,receipt.input);
    if (!source || source.session_id !== session || parseEventRow(source).mode !== event.mode) return;
  }
  if (!receipt || receipt.digest !== messageDigest(event.text, event.images, event.files ?? [], false, false)) return;
  // One replacement across devices, even for old cancellations. Keep the wire
  // format expected by Session.send and let the normal receipt deduplicate it.
  const hash = createHash('sha256').update('photo-retry:' + event.clientMessageId).digest('hex');
  const id = hash.replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, '$1-$2-4$3-8$4-$5');
  if (!db.query('SELECT 1 FROM message_receipts WHERE id=?').get(id)) return id;
}
