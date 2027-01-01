import { awaitingGeoReply } from './geo';
import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { isSpecialist, SECRETARY_ID } from './session-id';
import type { Sessions } from './sessions';
import { VoiceContext } from './voice-context';

// A confirmed text request goes through precisely the same queue and receipt
// checks as the composer. Never give the provider an MCP token or a file path.
export class LiveChat {
  private history: VoiceContext;
  constructor(private sessions:Sessions, private db:Database) {
    db.run('CREATE TABLE IF NOT EXISTS live_decisions (key TEXT PRIMARY KEY, created_at INTEGER NOT NULL)');
    this.history = new VoiceContext(db);
  }

  threads(tasks: {id:number;name:string}[] = []) {
    const live = new Map(tasks.map(t=>[t.id,t.name]));
    return this.sessions.list().filter(row=>row.secretary || (!row.hidden && isSpecialist(row) &&
      (!row.internal || (live.has(row.id) && !row.node_id))))
      .map(row=>({id:row.id,live:live.has(row.id),name:row.secretary?'Secretary':live.get(row.id) || row.name || 'Специалист №'+row.id,
        folder:row.folder, node:'node_id' in row ? row.node_id : null}));
  }

  awaitingReminder() { return awaitingGeoReply(this.db); }

  claim(key:string) {
    // At-most-once across *different* actions as well. A crash after claiming
    // requires reconciliation in chat, never an automatic second submission.
    const digest = createHash('sha256').update(key).digest('hex');
    return this.db.query('INSERT OR IGNORE INTO live_decisions VALUES (?,?)').run(digest,Date.now()).changes === 1;
  }

  releaseRejectedStart(key:string) {
    const digest = createHash('sha256').update(key).digest('hex');
    this.db.query('DELETE FROM live_decisions WHERE key = ?').run(digest);
  }

  send(text:string, key:string, thread:number) {
    if (!this.threads().some(t=>t.id===thread)) throw new Error('Тред недоступен');
    const bytes = createHash('sha256').update('secretary-live-chat\0'+key).digest();
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const clientId = bytes.subarray(0,16).toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/,'$1-$2-$3-$4-');
    if (thread !== SECRETARY_ID && 'sendToSpecialist' in this.sessions && typeof this.sessions.sendToSpecialist === 'function') {
      this.sessions.sendToSpecialist(thread, text, {clientMessageId:clientId});
    } else {
      const target = this.sessions.get(thread);
      if ('node_id' in target.info && target.info.node_id) throw new Error('Маршрут к машине недоступен');
      target.send(text, [], false, false, undefined, [], clientId, undefined, false, thread === SECRETARY_ID ? 'dictation' : false);
    }
    if (thread === SECRETARY_ID && this.db.query('SELECT 1 FROM geo_requests WHERE source=?').get(clientId))
      return 'Ответ на запрос о напоминании сохранён в чате.';
    const { delivery } = this.sessions.get(thread).clientReceipt(clientId);
    if (delivery === 'queued') return 'Запрос в очереди чата №'+thread+'. Выполнение пока не подтверждено.';
    if (delivery === 'cancelled') return 'Отправка в чат №'+thread+' отменена.';
    if (delivery === 'uncertain') return 'Доставка в чат №'+thread+' не подтверждена. Проверьте историю перед повтором.';
    return 'Запрос принят в чат №'+thread+'. О выполнении пока данных нет.';
  }

  read(action:'context'|'report', details = false) {
    const data = action === 'report' ? this.history.publicReport(this.sessions.get(SECRETARY_ID).queue.list()) : this.history.publicContext(details);
    return data || (action === 'report' ? 'Нет доступного отчёта.' : 'Нет доступной истории.');
  }
}
