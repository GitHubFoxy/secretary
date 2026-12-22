import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { specialistModel } from './persona';
import { SECRETARY_ID, type Session } from './session';
import type { NewSession, Sessions } from './sessions';
import type { Message } from './queue';
import { reportText, visibleAnswer } from './chat';

type Task = {
  session: Session;
  signal: AbortSignal;
  revision: string;
  cancelled: boolean;
  report?: Message;
};

export class CallTasks {
  private obsolete = new WeakMap<Session, Set<string>>();
  private tasks = new WeakMap<Session, Task>();
  // The socket lifetime cannot survive a restart. Durable message_receipts prevent
  // the original utterance from being accepted again, even in a different call.
  private receipts = new WeakMap<AbortSignal, Map<string, {request:string; task:Task}>>();

  constructor(private sessions: Sessions, private insert: (settings: NewSession) => Session) {}

  private status(task: Task) {
    const {id:taskId, status} = task.session.info;
    if (task.cancelled) return {taskId, status:status === 'running' ? 'cancelling' : 'cancelled'};
    if (status === 'interrupted') return {taskId, status};
    if (task.session.queue.list().some(item => item.clientMessageId === task.revision && !item.delivering)) return {taskId, status:'queued'};
    return {taskId, status:task.report ? 'completed' : status};
  }

  async run({action, message, taskId}: {action:string; message?:string; taskId?:number}) {
    const parent = this.sessions.get(SECRETARY_ID);
    const source = parent.callSource;
    const target = source?.speechTarget;
    const signal = target?.signal;
    const key = source?.clientMessageId;
    if (!source || !target || !signal || !key) throw new Error('Нужна принятая голосовая реплика активного звонка');
    if (!['start','status','update','cancel'].includes(action)) throw new Error('Неизвестное действие');
    if (action === 'start' ? taskId !== undefined : !Number.isSafeInteger(taskId)) throw new Error('Некорректный taskId');
    if (action === 'start' || action === 'update') {
      if (typeof message !== 'string' || !message.trim()) throw new Error('Нужно сообщение');
    } else if (message !== undefined) throw new Error('Сообщение нужно только для start и update');

    const receipts = this.receipts.get(signal) ?? new Map();
    this.receipts.set(signal, receipts);
    const request = JSON.stringify([action, taskId, message]);
    const replay = () => {
      const prior = receipts.get(key);
      if (!prior || action === 'status') return;
      if (prior.request !== request) throw new Error('Поручение по этой реплике уже принято');
      return this.status(prior.task);
    };
    const previous = replay();
    if (previous) return previous;

    let task: Task;
    if (action === 'start') {
      const root = parent.info.folder;
      const {harness, model, reasoning} = specialistModel(root) ?? parent.info;
      await this.sessions.check({harness, model, reasoning});
      if (parent.callSource !== source) throw new Error('Голосовой ход завершён');
      const concurrent = replay();
      if (concurrent) return concurrent;
      const session = this.insert({harness, model, reasoning, folder:mkdtempSync(join(root, 'call-')), name:'Поручение из звонка', parentId:SECRETARY_ID});
      task = {session, signal, revision:crypto.randomUUID(), cancelled:false};
      this.tasks.set(session, task);
      signal.addEventListener('abort', () => this.tasks.delete(session), {once:true});
    } else {
      const session = this.sessions.get(taskId);
      const owned = this.tasks.get(session);
      if (!owned || owned.signal !== signal || session.info.parent_id !== SECRETARY_ID) throw new Error('Нет доступа к поручению');
      task = owned;
      if (action === 'status') return this.status(task);
      if (task.cancelled) {
        if (action === 'update') throw new Error('Поручение отменено');
        return this.status(task);
      }
      if (task.report) {
        if (!parent.queue.has(task.report) || task.report.delivering) {
          if (action === 'update') throw new Error('Нельзя изменить поручение: отчёт уже передан');
          return this.status(task);
        }
        parent.queue.drop([task.report], 'cancelled');
        task.report = undefined;
      }
      task.cancelled = action === 'cancel';
      const obsolete = this.obsolete.get(session) ?? new Set<string>();
      obsolete.add(task.revision);
      this.obsolete.set(session, obsolete);
      task.revision = crypto.randomUUID();
      this.sessions.stop(session.id);
    }
    receipts.set(key, {request, task});
    if (action === 'update') task.session.sendReplacement(message!, task.revision);
    else if (action === 'start') task.session.send(message, [], false, false, undefined, [], task.revision);
    return this.status(task);
  }

  report(session: Session, source: string | undefined, answer: string, commit?: () => void) {
    // Returning false routes the answer to the ordinary parent chat, even after hangup.
    if (source && this.obsolete.get(session)?.has(source)) {
      commit?.();
      return true;
    }
    const task = this.tasks.get(session);
    if (!task || !source || task.revision !== source) return false;
    if (!task.cancelled && !task.report && visibleAnswer(answer)) {
      task.report = this.sessions.get(SECRETARY_ID).enqueueReport(reportText(session.info, answer), commit, true);
    } else commit?.();
    return true;
  }
}
