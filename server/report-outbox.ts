import type { Database } from 'bun:sqlite';
import { reportText } from './chat';
import type { Session } from './session';
import type { Schedules } from './schedules';

type PendingReport = { id: string; child_id: number; parent_id: number; text: string };

export class ReportOutbox {
  constructor(
    private db: Database,
    private sessions: ReadonlyMap<number, Session>,
    private schedules: Schedules,
  ) {}

  // Runs inside the transaction that records the terminal event and clears the checkpoint.
  replace(id: string | undefined, child: Session, answer: string) {
    this.discard(id);
    const source = child.info;
    if (!source.parent_id) return;
    id ??= crypto.randomUUID();
    this.db.query('INSERT INTO pending_reports (id, child_id, parent_id, text) VALUES (?, ?, ?, ?)')
      .run(id, source.id, source.parent_id, reportText(source, answer));
    return id;
  }

  discard(id?: string) {
    if (id) this.db.query('DELETE FROM pending_reports WHERE id = ?').run(id);
  }

  cancelSession(id: number) {
    this.db.query('DELETE FROM pending_reports WHERE child_id = ? OR parent_id = ?').run(id, id);
  }

  restore() {
    const reports = this.db.query<PendingReport, []>('SELECT * FROM pending_reports ORDER BY rowid').all();
    for (const report of reports) this.enqueue(report, 'restore');
  }

  deliver(id: string) {
    const report = this.db.query<PendingReport, [string]>('SELECT * FROM pending_reports WHERE id = ?').get(id);
    if (report) this.enqueue(report, 'live');
  }

  private enqueue(report: PendingReport, mode: 'restore' | 'live') {
    const child = this.sessions.get(report.child_id);
    const parent = this.sessions.get(report.parent_id);
    // MessageQueue runs commit inside the insert transaction before changing its in-memory list.
    const commit = () => this.discard(report.id);
    if (!parent || !child || parent.revoked || child.revoked || this.schedules.cancelled(child.id)) return commit();
    const source = child.info;
    if (source.parent_id !== parent.id || parent.info.orphaned_worker) return commit();
    if (mode === 'restore') parent.queue.add(report.text, [], false, false, undefined, [], { mode:'steer', commit });
    else parent.enqueueReport(report.text, commit);
  }
}
