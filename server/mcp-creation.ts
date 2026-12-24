import { creationReserved, messageIdUsed, receivedQueueId } from './message-receipts';
import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { isInternal, isSpecialist, SECRETARY_ID } from './session';
import { hostDenial } from './model-policy';
import type { Sessions } from './sessions';

type CreationRow = { caller_id: number; intent: string; child_id: number | null };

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
      hostDenial(sessions.harnesses, row) ||
      (destination !== null && !sessions.nodes.some(n => n.id === destination && n.harnesses.includes(row.harness)))) {
    throw new Error('Сессия недоступна');
  }
  return child;
}

export class CreationReceipts {
  constructor(private db: Database) {}

  has(key: string) {
    return creationReserved(this.db, key);
  }

  reserve(caller: number, key: string, args: Record<string, unknown>, independentVoice = false) {
    const db = this.db;
    const fields = Object.keys(args).sort().map(key => [key, args[key]]);
    const intent = createHash('sha256').update(JSON.stringify(independentVoice ? ["independentVoice", fields] : fields)).digest('hex');
    return db.transaction(() => {
      const saved = db.query<CreationRow, [string]>(`
        SELECT caller_id, intent, child_id FROM mcp_creations WHERE id = ?
      `).get(key);
      if (saved) {
        if (saved.caller_id !== caller || saved.intent !== intent) throw new Error('clientMessageId уже использован для другого запроса');
        const queueId = saved.child_id && receivedQueueId(db, saved.child_id, key);
        if (!saved.child_id || !queueId) throw new Error('Создание ещё идёт или результат неизвестен. Проверьте list и read, не меняйте UUID');
        return { replay: true as const, id: saved.child_id, queueId };
      }
      if (messageIdUsed(db, key)) throw new Error('clientMessageId уже использован для сообщения');
      db.run('INSERT INTO mcp_creations(id, caller_id, intent) VALUES (?, ?, ?)', [key, caller, intent]);
      return {
        replay: false as const, key,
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
