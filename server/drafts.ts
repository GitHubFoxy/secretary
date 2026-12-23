import type { Database } from 'bun:sqlite';

export function getDraft(db: Database, sessionId: number) {
  return (db.query('SELECT text FROM drafts WHERE session_id = ?').get(sessionId) as {text: string} | null)?.text ?? '';
}

// Keep the revision even when the text has been deleted.
export function draftState(db: Database, sessionId: number) {
  const state = db.query('SELECT revision, edit AS draftId FROM draft_versions WHERE session_id = ?').get(sessionId) as {revision:number; draftId:string} | null;
  return {text:getDraft(db, sessionId), revision:state?.revision ?? 0, draftId:state?.draftId ?? 'initial'};
}

export function saveDraft(db: Database, sessionId: number, text: unknown, draftId: string = crypto.randomUUID(), retryRevision?: number) {
  if (typeof text !== 'string' || typeof draftId !== 'string') throw new Error('Некорректный черновик');
  return db.transaction(() => {
    const current = draftState(db, sessionId);
    // A disconnected tab may replay a write whose ACK was lost, after another tab sent or edited it.
    if (current.draftId === draftId || (retryRevision !== undefined && retryRevision !== current.revision)) return {...current, unchanged:true};
    if (!/^[a-f0-9-]{36}$/.test(draftId)) throw new Error('Некорректный id черновика');
    if (!text) db.query('DELETE FROM drafts WHERE session_id = ?').run(sessionId);
    else db.query('INSERT INTO drafts VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at').run(sessionId, text, new Date().toISOString());
    const revision = current.revision + 1;
    db.query('INSERT OR REPLACE INTO draft_versions(session_id, revision, edit) VALUES (?, ?, ?)').run(sessionId, revision, draftId);
    return {text, revision, draftId};
  })();
}

export function acceptDraft(db: Database, sessionId: number, draftId: string) {
  const current = draftState(db, sessionId);
  if (!current.text || current.draftId !== draftId) return;
  db.query('DELETE FROM drafts WHERE session_id = ?').run(sessionId);
  db.query('INSERT OR REPLACE INTO draft_versions(session_id, revision, edit) VALUES (?, ?, ?)').run(sessionId, current.revision + 1, draftId);
  return {...current, text:'', revision:current.revision + 1, accepted:draftId};
}
