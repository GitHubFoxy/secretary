import { incomplete } from './voice-command';
import { taskOutcome, type TaskOutcome } from './task-outcome';
import { chatMessage } from './chat';
import type { Database } from 'bun:sqlite';
import { mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { specialistModel } from './persona';
import { SECRETARY_ID } from './session-id';
import type { Session } from './session';
import { SessionCreationRejected } from './session-creation';
import type { Sessions } from './sessions';

export class LiveStartRejected extends Error {
  readonly name = 'LiveStartRejected';
}

export type LiveTaskStatus = {
  task: number;
  status: 'queued' | 'running' | 'idle' | TaskOutcome | 'delivery_uncertain' | 'interrupted' | 'stopped' | 'cancelling';
  progress?: string;
  result?: string;
  error?: string;
};

// Sessions.create awaits model validation before the queue can persist a receipt.
// Share pending starts across callers, including separate connections to the same file.
type PendingStart = { request: string; result: Promise<LiveTaskStatus> };
const starts = new Map<string | Database, Map<string, PendingStart>>();

const defaultName = 'Поручение из звонка';

const ownedTasks = `SELECT s.id, s.name, s.folder, r.request
  FROM live_task_requests r JOIN sessions s ON s.id = r.task
  WHERE r.action = 'start' AND s.parent_id = ? AND s.folder = r.folder`;

function validFolder(folder: string) {
  try {
    return realpathSync(folder) === folder;
  } catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'EACCES', 'ELOOP', 'ENOTDIR'].includes(String(error.code))) return false;
    throw error;
  }
}

export class LiveTasks {
  private readonly databaseId: string | Database;

  constructor(private sessions: Sessions, private db: Database) {
    const main = db.query('PRAGMA database_list').get() as { file: string };
    this.databaseId = main.file || db;
    db.run(`CREATE TABLE IF NOT EXISTS live_task_requests (
      key TEXT PRIMARY KEY NOT NULL, request TEXT NOT NULL, task INTEGER NOT NULL,
      action TEXT NOT NULL, folder TEXT NOT NULL
    )`);
    if (!db.query("SELECT 1 FROM pragma_table_info('live_task_requests') WHERE name = 'queue_id'").get())
      db.run('ALTER TABLE live_task_requests ADD COLUMN queue_id INTEGER');
    db.run('CREATE INDEX IF NOT EXISTS live_task_actions ON live_task_requests(task, action)');
  }

  private async create() {
    let folder: string | undefined;
    try {
      const parent = this.sessions.get(SECRETARY_ID).info;
      const { harness, model, reasoning } = specialistModel(parent.folder) ?? parent;
      folder = mkdtempSync(join(realpathSync(parent.folder), 'live-'));
      return await this.sessions.create({
        harness, model, reasoning, parentId: SECRETARY_ID, name: defaultName, folder,
      });
    } catch (cause) {
      // After insertion even an onChange failure must not invite a second launch.
      if (folder !== undefined) {
        if (!(cause instanceof SessionCreationRejected)) throw cause;
        rmdirSync(folder);
      }
      throw new LiveStartRejected(cause instanceof Error ? cause.message : String(cause), { cause });
    }
  }

  list(): { id: number; name: string }[] {
    const rows = this.db.query(`${ownedTasks} AND NOT EXISTS (
      SELECT 1 FROM live_task_requests c WHERE c.task = s.id AND c.action = 'cancel'
    ) ORDER BY s.id DESC`).all(SECRETARY_ID) as { id: number; name: string | null; folder: string; request: string }[];
    return rows.filter(row => validFolder(row.folder)).map(({ id, name, request }) => {
      if (name && name !== defaultName) return { id, name };
      const [, , text] = JSON.parse(request);
      return { id, name: Array.from(text.trim().replace(/\s+/g, ' ')).slice(0, 80).join('') };
    });
  }

  private owned(task: number) {
    const row = this.db.query(`${ownedTasks} AND s.id = ?`).get(SECRETARY_ID, task) as { folder: string } | null;
    if (!row || !validFolder(row.folder)) throw new Error('Нет доступа к поручению');
    return this.sessions.get(task);
  }

  private cancelled(task: number) {
    return !!this.db.query("SELECT 1 FROM live_task_requests WHERE task = ? AND action = 'cancel'").get(task);
  }

  private lastMessage(task: number, queueId: number | null) {
    if (queueId === null) return;
    using rows = this.db.prepare<{json:string}, [number]>('SELECT json FROM events WHERE session_id = ? ORDER BY rowid DESC');
    let last;
    for (const row of rows.iterate(task)) {
      const event = JSON.parse(row.json);
      if (event.type === 'user') return event.queueId === queueId ? last : undefined;
      if (event.type === 'cancelled' || event.type === 'delivery_uncertain') {
        if (event.queueId === queueId) return chatMessage(event);
        continue;
      }
      last ??= chatMessage(event);
    }
  }

  private status(session: Session, key?: string): LiveTaskStatus {
    const { id: task, status } = session.info;
    if (status !== 'running' && status !== 'idle' && status !== 'interrupted' && status !== 'stopped')
      throw new Error('Неизвестный статус сессии');
    const work = this.sessions.schedules.workInTree(task);
    if (this.cancelled(task)) return { task, status: work.running || work.queued ? 'cancelling' : 'cancelled' };
    const request = this.db.query(`SELECT key, queue_id FROM live_task_requests
      WHERE task = ? AND action IN ('start','followup') ORDER BY rowid DESC LIMIT 1`).get(task) as {key:string; queue_id:number|null};
    if (key && key !== request.key) return {task, status:'idle'};
    const pending = session.queue.list().find(item => item.id === request.queue_id);
    if (pending) return {task, status: pending.uncertain ? 'delivery_uncertain' : status === 'interrupted' ? status : 'queued'};
    const last = this.lastMessage(task, request.queue_id);
    // A discarded followup says nothing about work still running in the tree.
    if (status === 'idle' || last?.kind === 'uncertain' || last?.kind === 'cancelled') {
      if (work.running) return {task,status:'running'};
      if (work.queued || this.sessions.creatingChild(task)) return {task,status:'queued'};
      if (last?.kind === 'uncertain') return {task,status:'delivery_uncertain'};
      if (last?.kind === 'cancelled') return {task,status:'cancelled'};
    }
    if (status === 'interrupted' || status === 'stopped')
      return last?.kind === 'error' ? {task, status:'failed', error:last.text} : {task, status};
    if (status === 'idle' && last?.kind === 'error') return {task,status:'failed',error:last.text};
    if (status === 'idle' && last?.kind === 'agent' && !last.progress && last.text) return { task, status: taskOutcome(last.text), result: last.text };
    if (status === 'running' && last?.kind === 'step') return {task,status,progress:last.tool};
    if (status === 'running' && last?.kind === 'agent') return {task,status,progress:last.text};
    return { task, status };
  }

  async run(action: string, task: number, text: string, key: string): Promise<LiveTaskStatus> {
    if (!['start', 'followup', 'status', 'cancel'].includes(action)) throw new Error('Неизвестное действие');
    if (!Number.isSafeInteger(task) || (action === 'start' ? task !== 0 : task <= 0)) throw new Error('Некорректный номер поручения');
    if (typeof text !== 'string' || (action === 'start' || action === 'followup' ? !text.trim() : text !== ''))
      throw new Error('Текст нужен только для start и followup');
    if (action === 'start' && incomplete(text)) throw new LiveStartRejected('Уточните задание');
    if (action === 'status') return this.status(this.owned(task));
    if (typeof key !== 'string' || !key.trim() || key.includes('\0')) throw new Error('Нужен ключ запроса');

    const request = JSON.stringify([action, task, text]);
    const pending = starts.get(this.databaseId);
    const previous = pending?.get(key) ?? this.db.query(
      'SELECT request, task FROM live_task_requests WHERE key = ?'
    ).get(key) as { request: string; task: number } | null;
    if (previous) {
      if (previous.request !== request) throw new Error('Ключ уже использован для другого запроса');
      return 'result' in previous ? previous.result : this.status(this.owned(previous.task), action === 'cancel' ? undefined : key);
    }

    if (action !== 'start') return this.dispatch(this.owned(task), action, text, key, request);

    const entries = pending ?? new Map<string, PendingStart>();
    // Register the key before even a synchronous checkModel callback can re-enter run.
    const result = Promise.resolve().then(async () => {
      const session = await this.create();
      if (!validFolder(session.info.folder)) throw new Error('Рабочая папка поручения изменилась');
      return this.dispatch(session, action, text, key, request);
    });
    entries.set(key, { request, result });
    starts.set(this.databaseId, entries);
    try {
      return await result;
    } finally {
      entries.delete(key);
      if (!entries.size) starts.delete(this.databaseId);
    }
  }

  private dispatch(session: Session, action: string, text: string, key: string, request: string) {
    const task = session.id;
    const record = (effect: string, queueId?: number) => {
      this.db.query('INSERT INTO live_task_requests (key, request, task, action, folder, queue_id) VALUES (?, ?, ?, ?, ?, ?)')
        .run(key, request, task, effect, session.info.folder, queueId ?? null);
    };
    if (action === 'cancel') {
      this.db.transaction(() => {
        if (this.cancelled(task)) { record(action); return; }
        const { status, result } = this.status(session);
        if (result !== undefined || status === 'failed' || status === 'delivery_uncertain') {
          // Consume the key so a replay cannot stop a later followup.
          record('cancel_noop');
          return;
        }
        record(action);
        this.sessions.schedules.removeTree(task);
        this.sessions.stop(task);
      })();
    } else {
      if (this.cancelled(task)) throw new Error('Поручение отменено');
      // The queue commits the receipt with the message before starting the turn.
      session.enqueueScheduled(text, (id?: number) => record(action, id));
    }
    return this.status(session);
  }
}
