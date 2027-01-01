import { ReportRoute } from './queue';
import type { Database } from 'bun:sqlite';
import type { Sessions } from './sessions';

export function nextCron(expression: string, after: number) {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('Cron должен содержать пять полей');
  const fields = parts.map((field, i) => {
    const [min, max] = [[0,59], [0,23], [1,31], [1,12], [0,7]][i];
    const values = new Set<number>();
    for (const part of field.split(',')) {
      const m = /^(\*|\d+|\d+-\d+)(?:\/(\d+))?$/.exec(part);
      if (!m || (m[2] && m[1] !== '*')) throw new Error('Некорректное поле cron');
      const step = m[2] ? Number(m[2]) : 1;
      const [start, end] = m[1] === '*' ? [min, max] : m[1].split('-').map(Number);
      const last = end ?? start;
      if (!step || start < min || last > max || start > last) throw new Error('Некорректное поле cron');
      for (let n = start; n <= last; n += step) values.add(i === 4 && n === 7 ? 0 : n);
    }
    return values;
  });
  for (let time = Math.floor(after / 60000) * 60000 + 60000; time <= after + 8 * 366 * 86400000; time += 60000) {
    const d = new Date(time);
    const day = fields[2].has(d.getDate()), weekday = fields[4].has(d.getDay());
    const matches = parts[2] === '*' ? weekday : parts[4] === '*' ? day : day || weekday;
    if (fields[0].has(d.getMinutes()) && fields[1].has(d.getHours()) && fields[3].has(d.getMonth() + 1) && matches) return time;
  }
  throw new Error('Не найдено следующее время cron');
}

type Schedule = { id: number; session_id: number; text: string; cron: string | null; next_run: number | null; last_run: number | null };
const tree = `WITH RECURSIVE tree(id) AS (
  VALUES (?) UNION SELECT sessions.id FROM sessions JOIN tree ON sessions.parent_id = tree.id
)`;

export class Schedules {
  constructor(private db: Database, private sessions: Sessions) {}
  cancelled(sessionId: number) {
    // The dispatcher can run without LiveTasks, including on an existing Host.
    if (!this.db.query("SELECT 1 FROM sqlite_schema WHERE name = 'live_task_requests'").get()) return false;
    return !!this.db.query(`WITH RECURSIVE ancestors(id) AS (
      VALUES (?) UNION SELECT parent_id FROM sessions JOIN ancestors ON sessions.id = ancestors.id
    ) SELECT 1 FROM live_task_requests WHERE action = 'cancel' AND task IN ancestors LIMIT 1`).get(sessionId);
  }
  removeTree(sessionId: number) {
    this.db.query(`${tree} DELETE FROM schedules WHERE session_id IN tree`).run(sessionId);
  }
  workInTree(sessionId: number) {
    return this.db.query(`${tree} SELECT
      EXISTS(SELECT 1 FROM sessions WHERE id IN tree AND status = 'running') AS running,
      EXISTS(SELECT 1 FROM schedules WHERE session_id IN tree AND next_run IS NOT NULL)
        OR EXISTS(SELECT 1 FROM pending_messages WHERE session_id IN tree) AS queued`).get(sessionId) as {running:number;queued:number};
  }
  add(sessionId: number, text: unknown, cron: unknown, at: unknown, now = Date.now(), route = ReportRoute.Parent, continuation?:number) {
    this.sessions.get(sessionId).requireAccess();
    if (this.cancelled(sessionId)) throw new Error('Поручение отменено');
    if (typeof text !== 'string' || !text.trim()) throw new Error('Укажите текст');
    if ((cron === undefined) === (at === undefined)) throw new Error('Укажите cron или at');
    let next: number;
    if (cron !== undefined) {
      if (typeof cron !== 'string') throw new Error('Некорректный cron');
      next = nextCron(cron, now);
    } else {
      if (typeof at !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/i.test(at)) throw new Error('Укажите время с часовым поясом');
      next = Date.parse(at);
      if (!Number.isFinite(next) || next <= now) throw new Error('Время должно быть в будущем');
    }
    const result = this.db.query('INSERT INTO schedules (session_id, text, cron, next_run, delegated, continuation) VALUES (?, ?, ?, ?, ?, ?)').run(sessionId, text.trim(), typeof cron === 'string' ? cron : null, next, route, continuation ?? null);
    return { id: Number(result.lastInsertRowid), next_run: new Date(next).toISOString() };
  }
  list(ids: number[]) { return (this.db.query('SELECT id, session_id, text, cron, next_run, last_run FROM schedules ORDER BY id').all() as Schedule[]).filter(row => ids.includes(row.session_id)); }
  remove(id: unknown, ids: number[]) {
    if (!Number.isSafeInteger(id)) throw new Error('Некорректный id');
    const row = this.db.query('SELECT * FROM schedules WHERE id = ?').get(id) as Schedule | null;
    if (!row || !ids.includes(row.session_id)) throw new Error('Расписание не найдено');
    this.db.query('DELETE FROM schedules WHERE id = ?').run(row.id);
    return { ok: true };
  }
  disable(sessionId: number) {
    this.db.query('UPDATE schedules SET next_run = NULL WHERE session_id = ?').run(sessionId);
  }
  tick(now = Date.now()) {
    const due = this.db.query('SELECT * FROM schedules WHERE next_run <= ? ORDER BY next_run, id').all(now) as (Schedule & {delegated: ReportRoute; continuation:number|null})[];
    for (const row of due) {
      // Old Host-created resumptions must not replay an accepted prompt after upgrade.
      if (!row.cron && this.db.query("SELECT 1 FROM request_steps WHERE schedule=? AND session=? AND state='limit'").get(row.id,row.session_id)) {
        this.db.run('UPDATE schedules SET next_run=NULL WHERE id=?',[row.id]);
        continue;
      }
      // Dispatching an earlier row can synchronously cancel another due task.
      if (!this.db.query('SELECT 1 FROM schedules WHERE id = ? AND next_run = ?').get(row.id, row.next_run)) continue;
      if (this.cancelled(row.session_id)) {
        this.db.query('DELETE FROM schedules WHERE id = ?').run(row.id);
        continue;
      }
      if (row.continuation && this.db.query(`SELECT 1 FROM assignment_watch w WHERE step=?
        AND (phase IN ('paused','waiting','cancelled','blocked')
          OR EXISTS(SELECT 1 FROM pending_messages WHERE json_extract(images,'$.assignmentTask')=w.task)
          OR EXISTS(SELECT 1 FROM request_steps r JOIN request_steps n ON n.parent=r.id
          WHERE r.kind='report' AND r.parent=w.step AND n.kind='send' AND n.state='queued'))`).get(row.continuation)) continue;
      const session = this.sessions.get(row.session_id);
      if (row.continuation && (session.busy || session.queue.length)) continue;
      if (session.revoked) {
        this.disable(row.session_id);
        continue;
      }
      const next = row.cron ? nextCron(row.cron, now) : null;
      session.enqueueScheduled(`[по расписанию] ${row.text}\nЗапланировано: ${new Date(row.next_run!).toISOString()}`, id => {
        if (row.cron) this.db.query('UPDATE schedules SET next_run = ?, last_run = ? WHERE id = ?').run(next, row.next_run, row.id);
        else this.db.query('DELETE FROM schedules WHERE id = ?').run(row.id);
      }, row.delegated, row.continuation ?? undefined);
    }
  }
}
