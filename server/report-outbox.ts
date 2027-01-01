import type { Database } from 'bun:sqlite';
import { ReportRoute } from './queue';
import { reportText } from './chat';
import { isSpecialist, isInternal, SECRETARY_ID } from './session-id';
import type { Session } from './session';
import type { Schedules } from './schedules';

type PendingReport = { id: string; child_id: number; parent_id: number; route: ReportRoute | null; text: string };

export class ReportOutbox {
  constructor(
    private db: Database,
    private sessions: ReadonlyMap<number, Session>,
    private schedules: Schedules,
  ) {}

  // Runs inside the transaction that records the terminal event and clears the checkpoint.
  replace(id: string | undefined, child: Session, recipient: number, answer: string, route: ReportRoute) {
    this.discard(id);
    const source = child.info;
    id ??= crypto.randomUUID();
    this.db.query('INSERT INTO pending_reports (id, child_id, parent_id, text, route) VALUES (?, ?, ?, ?, ?)')
      .run(id, source.id, recipient, reportText(source, answer), route);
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

  deliver(id: string,returnVoice?:(text:string)=>void) {
    const report = this.db.query<PendingReport, [string]>('SELECT * FROM pending_reports WHERE id = ?').get(id);
    if (report) this.enqueue(report, 'live',returnVoice);
  }

  private enqueue(report: PendingReport, mode: 'restore' | 'live',returnVoice?:(text:string)=>void) {
    const child = this.sessions.get(report.child_id);
    const parent = this.sessions.get(report.parent_id);
    // MessageQueue runs commit inside the insert transaction before changing its in-memory list.
    const commit = () => this.discard(report.id);
    if (!parent || !child || parent.revoked || child.revoked || this.schedules.cancelled(child.id)) return commit();
    const source = child.info;
    // A standalone Specialist can reply only to the Secretary recorded by the Host.
    const delegated = source.parent_id === null && parent.id === SECRETARY_ID && isSpecialist(source) && !isInternal(source);
    if ((!delegated && source.parent_id !== parent.id) || parent.info.orphaned_worker) return commit();
    const route = report.route ?? (parent.id === SECRETARY_ID ? ReportRoute.Parent : ReportRoute.Owner);
    const origin = {kind:'report' as const, report:report.id};
    if (mode === 'restore') parent.queue.add(report.text, [], false, false, undefined, [], { origin, route, mode:'steer', commit });
    else parent.enqueueReport(report.text, commit, !!returnVoice, origin,returnVoice,route);
  }
}
