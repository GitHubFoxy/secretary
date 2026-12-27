import type { Database } from 'bun:sqlite';
import type { LiveChat } from './live-chat';
import { pendingWithReceipts } from './message-receipts';
import { taskOutcome } from './task-outcome';

export const labels = {
  pending:'Подтверждения отправки пока нет. Не повторяйте запрос автоматически.',
  queued:'Сообщение в очереди. Исполнитель ещё не подтвердил приём.',
  accepted:'Исполнитель принял сообщение. Выполнение пока не подтверждено.',
  outcome_unknown:'Исполнитель принял сообщение. Итог неизвестен. Повторно не отправляю.',
  blocked:'Исполнитель сообщил о препятствии. Поручение не выполнено.',
  failed:'При выполнении произошла ошибка.',
  cancelled:'Поручение отменено. Ранее совершённые действия могли сохраниться.',
  reported:'Получен ответ специалиста. Успех самого действия не подтверждён.',
  succeeded:'Действие подтверждено.',
  uncertain:'Нет подтверждения доставки. Повторно не отправляю.',
  denied:'Сообщение не отправлено. Адресат недоступен.',
};
type Receipt = {key:string; target:number; status:keyof typeof labels};

export function reserveVoice(db: Database, chat: LiveChat, callId: string, target: number | null, key: string, intent: string, id: string) {
  const previous = db.query<{intent:string},[string]>('SELECT intent FROM voice_operations WHERE key=?').get(key);
  if (previous) {
    if (previous.intent !== intent) throw new Error('Запрос уже использован для другого действия');
    return;
  }
  const uuid = crypto.randomUUID();
  db.transaction(() => {
    if (!chat.claim(id)) throw new Error('Запрос уже зарегистрирован');
    db.run("INSERT INTO voice_operations(key,intent,client_id,target,call_id,status) VALUES(?,?,?,?,?,'pending')",
      [key,intent,uuid,target,callId]);
  })();
  return {
    uuid,
    mark(status: 'blocked' | 'denied' | 'uncertain' | 'reported' | 'succeeded') {
      db.run("UPDATE voice_operations SET status=? WHERE key=? AND status='pending'", [status,key]);
    },
  };
}

export function voiceDelivery(db: Database, callId: string, target?:number,key?:string) {
  const row = db.query<Receipt,[string,number|null,number|null,string|null,string|null]>(
    'SELECT key,target,status FROM voice_operations WHERE call_id=? AND target IS NOT NULL AND (? IS NULL OR target=?) AND (? IS NULL OR key=?) ORDER BY rowid DESC LIMIT 1'
  ).get(callId,target??null,target??null,key??null,key??null);
  if (!row) return 'Пока не вижу подтверждения отправки.';
  return (key ? 'Адресат №' : 'Последняя отправка в этом звонке, адресат №')+row.target+'. '+labels[row.status];
}

// Called inside the same transaction as the queue row and its receipt.
export function enqueueVoice(db: Database, session: number, id: string) {
  db.run("UPDATE voice_operations SET status='queued' WHERE client_id=? AND target=? AND status='pending'", [id,session]);
}

export function resolveVoice(db: Database, session: number, id: string, type: string) {
  const status = type === 'user' ? 'accepted' : type === 'cancelled' ? 'cancelled' : 'uncertain';
  db.run('UPDATE voice_operations SET status=? WHERE client_id=? AND target=?', [status,id,session]);
}

export function finishVoice(db: Database, session: number, items: {clientMessageId?:string}[], turn: {
  completed: boolean; interrupted: boolean; terminalFailure: boolean; awaitingCodexEnd: boolean; answer?: string;
}) {
  for (const {clientMessageId} of items) {
    if (!clientMessageId || !db.query("SELECT 1 FROM voice_operations WHERE client_id=? AND target=? AND status='accepted'")
      .get(clientMessageId,session)) continue;
    const status = !turn.completed && turn.interrupted ? 'cancelled'
      : turn.terminalFailure || !turn.completed ? 'failed'
      : turn.awaitingCodexEnd || items.length !== 1 || !turn.answer ? 'outcome_unknown'
      : taskOutcome(turn.answer);
    db.run("UPDATE voice_operations SET status=? WHERE client_id=? AND target=? AND status='accepted'",
      [status,clientMessageId,session]);
  }
}

export function discardVoice(db: Database, session: number) {
  db.run("UPDATE voice_operations SET status='uncertain' WHERE target=? AND status IN ('pending','queued')", [session]);
}

export function recoverVoice(db: Database) {
  // The adapter cannot confirm its final outcome across a process restart.
  db.run("UPDATE voice_operations SET status='outcome_unknown' WHERE status='accepted'");
  // A crash between reserving the voice decision and dispatch must never trigger a replay.
  db.run(`UPDATE voice_operations SET status = CASE WHEN EXISTS (
    SELECT 1 FROM ${pendingWithReceipts} p
    WHERE p.clientMessageId = voice_operations.client_id AND p.session_id = voice_operations.target
  ) THEN 'queued' ELSE 'uncertain' END WHERE status IN ('pending','queued')`);
}
