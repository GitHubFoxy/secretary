import { taskOutcome, type TaskOutcome } from './task-outcome';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { specialistModel } from './persona';
import { SECRETARY_ID } from './session-id';
import type { Session } from './session';
import type { NewSession } from './session-creation';
import type { Sessions } from './sessions';
import type { Message } from './queue';
import { reportText, visibleAnswer } from './chat';

const taskPrefix = 'call-';

export function isCallFolder(folder: string, root: string) {
  return folder.startsWith(root + '/' + taskPrefix);
}

type Task = {
  session: Session;
  signal: AbortSignal;
  revision: string;
  cancelled: boolean;
  report?: {message: Message; outcome: TaskOutcome};
};

export class CallTasks {
  private obsolete = new WeakMap<Session, Set<string>>();
  private tasks = new WeakMap<Session, Task>();
  // The socket lifetime cannot survive a restart. Durable message_receipts prevent
  // the original utterance from being accepted again, even in a different call.
  private receipts = new WeakMap<AbortSignal, Map<string, {request:string; task:Task; revision:string}>>();

  constructor(private sessions: Sessions, private insert: (settings: NewSession) => Session) {}

  private pending(task: Task) {
    return task.session.queue.list().find(item => item.clientMessageId === task.revision);
  }

  private status(task: Task) {
    const {id:taskId, status} = task.session.info;
    if (task.cancelled) return {taskId, status:status === 'running' ? 'cancelling' : 'cancelled'};
    const pending = this.pending(task);
    if (pending) return {taskId, status:status === 'interrupted' ? status : pending.delivering ? 'running' : 'queued'};
    const input = task.session.events().findLast(event => event.clientMessageId === task.revision);
    if (input?.type === 'cancelled' || input?.type === 'delivery_uncertain') return {taskId, status:input.type};
    if (!task.report) return {taskId, status};
    const parent = this.sessions.get(SECRETARY_ID);
    const {message:report, outcome} = task.report;
    if (parent.queue.has(report)) return {taskId, status:report.delivering ? 'running' : 'queued'};
    const matches = (event: {queueId?: number}) => event.queueId === report.id;
    const delivery = parent.events(32).findLast(matches) ?? parent.events().findLast(matches);
    if (delivery?.type === 'cancelled') return {taskId, status:'cancelled'};
    if (delivery?.type !== 'user' || input?.type !== 'user') return {taskId, status:'delivery_uncertain'};
    return {taskId, status:outcome};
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
      if (!prior.task.cancelled && prior.revision !== prior.task.revision)
        return {taskId:prior.task.session.id, status:'idle'};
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
      const session = this.insert({harness, model, reasoning, folder:mkdtempSync(join(root, taskPrefix)), name:'Поручение из звонка', parentId:SECRETARY_ID});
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
        if (!parent.queue.has(task.report.message) || task.report.message.delivering) {
          if (action === 'update') throw new Error('Нельзя изменить поручение: отчёт уже вышел из очереди или передаётся');
          return this.status(task);
        }
        parent.queue.drop([task.report.message], 'cancelled');
        task.report = undefined;
      }
      task.cancelled = action === 'cancel';
      const obsolete = this.obsolete.get(session) ?? new Set<string>();
      obsolete.add(task.revision);
      this.obsolete.set(session, obsolete);
      task.revision = crypto.randomUUID();
      this.sessions.stop(session.id);
    }
    receipts.set(key, {request, task, revision:task.revision});
    if (action === 'update') task.session.sendReplacement(message!, task.revision);
    else if (action === 'start') task.session.send(message, [], { inputFiles: [], clientMessageId: task.revision });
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
    // A failed launch leaves the same revision available for retry. Discard its
    // provisional outbox entry so recovery cannot deliver it as a final answer.
    if (!task.cancelled && !task.report && !this.pending(task) && visibleAnswer(answer)) {
      const message = this.sessions.get(SECRETARY_ID).enqueueReport(reportText(session.info, answer), commit, true);
      task.report = {message, outcome:taskOutcome(answer)};
    } else commit?.();
    return true;
  }
}
