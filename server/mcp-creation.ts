import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { isInternal, isSpecialist, SECRETARY_ID } from './session';
import { allowedModel } from './model-policy';
import type { Sessions } from './sessions';

type CreationRow = { caller_id: number; intent: string; child_id: number | null; queue_id: number | null };

export function checkCreator(sessions: Sessions, callerId: number, nodeId: string | null) {
  const caller = sessions.get(callerId);
  caller.requireAccess();
  const row = caller.info;
  if (row.hidden || row.node_id !== nodeId || (callerId !== SECRETARY_ID && !isSpecialist(row) && !sessions.isGroupLead(row))) {
    throw new Error('Создание недоступно');
  }
}

export function checkChild(sessions: Sessions, callerId: number, id: number, destination: string | null) {
  const child = sessions.get(id);
  child.requireAccess();
  const row = child.info;
  if (row.parent_id !== callerId || row.node_id !== destination || row.hidden || row.orphaned_worker ||
      (callerId === SECRETARY_ID && (!isSpecialist(row) || isInternal(row))) ||
      !sessions.harnesses.includes(row.harness) || !allowedModel(row.harness, row.model) ||
      (destination !== null && !sessions.nodes.some(n => n.id === destination && n.harnesses.includes(row.harness)))) {
    throw new Error('Сессия недоступна');
  }
  return child;
}

export class CreationReceipts {
  constructor(private db: Database) {}

  has(key: string) {
    return !!this.db.query('SELECT 1 FROM mcp_creations WHERE id = ?').get(key);
  }

  reserve(caller: number, key: string, args: Record<string, unknown>, independentVoice = false) {
    const db = this.db;
    const fields = Object.keys(args).sort().map(key => [key, args[key]]);
    const intent = createHash('sha256').update(JSON.stringify(independentVoice ? ["independentVoice", fields] : fields)).digest('hex');
    return db.transaction(() => {
      const saved = db.query<CreationRow, [string]>(`
        SELECT c.caller_id, c.intent, c.child_id, r.pending_id AS queue_id
        FROM mcp_creations c LEFT JOIN message_receipts r ON r.id = c.id AND r.session_id = c.child_id
        WHERE c.id = ?
      `).get(key);
      if (saved) {
        if (saved.caller_id !== caller || saved.intent !== intent) throw new Error('clientMessageId уже использован для другого запроса');
        if (!saved.child_id || !saved.queue_id) throw new Error('Создание ещё идёт или результат неизвестен. Проверьте list и read, не меняйте UUID');
        return { replay: true as const, id: saved.child_id, queueId: saved.queue_id };
      }
      if (db.query('SELECT 1 FROM message_receipts WHERE id = ?').get(key)) throw new Error('clientMessageId уже использован для сообщения');
      db.run('INSERT INTO mcp_creations(id, caller_id, intent) VALUES (?, ?, ?)', [key, caller, intent]);
      return {
        replay: false as const,
        bind(id: number) {
          const result = db.query('UPDATE mcp_creations SET child_id = ? WHERE id = ? AND child_id IS NULL').run(id, key);
          if (!result.changes) throw new Error('Резерв создания утрачен');
        },
        release() {
          db.run('DELETE FROM mcp_creations WHERE id = ? AND child_id IS NULL', [key]);
        },
      };
    }).immediate();
  }
}
