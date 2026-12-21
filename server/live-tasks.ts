import type { Database } from 'bun:sqlite';
import { mkdtempSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { allowedModel } from './model-policy';
import { specialistModel } from './persona';
import { SECRETARY_ID, type Session } from './session';
import type { Sessions } from './sessions';

export type LiveTaskStatus = {
  task: number;
  status: 'queued' | 'running' | 'idle' | 'completed' | 'interrupted' | 'stopped' | 'cancelling' | 'cancelled';
  progress?: string;
  result?: string;
  error?: string;
};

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
  constructor(private sessions: Sessions, private db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS live_task_requests (
      key TEXT PRIMARY KEY NOT NULL, request TEXT NOT NULL, task INTEGER NOT NULL,
      action TEXT NOT NULL, folder TEXT NOT NULL
    )`);
    db.run('CREATE INDEX IF NOT EXISTS live_task_actions ON live_task_requests(task, action)');
  }

  private create() {
    const parent = this.sessions.get(SECRETARY_ID).info;
    const { harness, model, reasoning } = specialistModel(parent.folder) ?? parent;
    if (!this.sessions.harnesses.includes(harness) || typeof model !== 'string' || !allowedModel(harness, model))
      throw new Error('Модель Specialist недоступна на этом Host');
    // Sessions.create awaits model discovery. Only use Host settings for synchronous dispatch.
    return this.sessions['insert']({
      harness, model, reasoning, parentId: SECRETARY_ID, name: defaultName,
      folder: mkdtempSync(join(realpathSync(parent.folder), 'live-')),
    });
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

  private status(session: Session): LiveTaskStatus {
    const { id: task, status } = session.info;
    if (status !== 'running' && status !== 'idle' && status !== 'interrupted' && status !== 'stopped')
      throw new Error('Неизвестный статус сессии');
    if (this.cancelled(task)) return { task, status: status === 'running' ? 'cancelling' : 'cancelled' };
    const last = this.sessions.chatHistory(task, 1).at(-1);
    if (status === 'interrupted') return { task, status, error: last?.kind === 'error' ? last.text : undefined };
    if (session.queue.length) return { task, status: session.queue.list().some(item => !item.delivering) ? 'queued' : status };
    if (status === 'running' && last?.kind === 'step') return { task, status, progress: last.tool };
    if (status === 'idle' && last?.kind === 'agent') return { task, status: 'completed', result: last.text };
    if (status === 'running' && last?.kind === 'agent') return { task, status, progress: last.text };
    return { task, status };
  }

  run(action: string, task: number, text: string, key: string): LiveTaskStatus {
    if (!['start', 'followup', 'status', 'cancel'].includes(action)) throw new Error('Неизвестное действие');
    if (!Number.isSafeInteger(task) || (action === 'start' ? task !== 0 : task <= 0)) throw new Error('Некорректный номер поручения');
    if (typeof text !== 'string' || (action === 'start' || action === 'followup' ? !text.trim() : text !== ''))
      throw new Error('Текст нужен только для start и followup');
    if (action === 'status') return this.status(this.owned(task));
    if (typeof key !== 'string' || !key.trim() || key.includes('\0')) throw new Error('Нужен ключ запроса');

    const request = JSON.stringify([action, task, text]);
    const prior = this.db.query('SELECT request, task FROM live_task_requests WHERE key = ?').get(key) as {request:string; task:number} | null;
    if (prior) {
      if (prior.request !== request) throw new Error('Ключ уже использован для другого запроса');
      return this.status(this.owned(prior.task));
    }

    const session = action === 'start' ? this.create() : this.owned(task);
    const record = () => {
      this.db.query('INSERT INTO live_task_requests (key, request, task, action, folder) VALUES (?, ?, ?, ?, ?)')
        .run(key, request, session.id, action, session.info.folder);
    };
    if (action === 'cancel') {
      this.db.transaction(() => {
        const stopped = this.cancelled(task);
        record();
        if (!stopped) this.sessions.stop(task);
      })();
    } else {
      if (this.cancelled(session.id)) throw new Error('Поручение отменено');
      // The queue commits the receipt with the message before starting the turn.
      session.enqueueScheduled(text, record);
    }
    return this.status(session);
  }
}
