import type {Database} from 'bun:sqlite';
import type {Sessions} from './sessions';
import {SECRETARY_ID} from './session-id';
import {ReportRoute} from './queue';

const delays=[60_000,300_000,900_000];

// The ledger is independent of active_turns. Never adopt historical sends on upgrade.
export function prepareWatch(db:Database) {
  db.run(`CREATE TABLE IF NOT EXISTS assignment_watch(
    task INTEGER PRIMARY KEY, step INTEGER UNIQUE NOT NULL, owner INTEGER NOT NULL,
    phase TEXT NOT NULL DEFAULT 'open', checkpoint INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
    due INTEGER NOT NULL, notified INTEGER NOT NULL DEFAULT 0)`);
  db.run(`CREATE TRIGGER IF NOT EXISTS watch_accept AFTER UPDATE OF state ON request_steps
    WHEN NEW.kind='send' AND NEW.state='accepted' AND OLD.state='queued'
    BEGIN INSERT OR IGNORE INTO assignment_watch(task,step,owner,due)
      SELECT NEW.id,NEW.id,NEW.session,unixepoch()*1000+60000
      FROM request_steps p WHERE p.id=NEW.parent AND p.session=${SECRETARY_ID}
      AND NEW.session!=${SECRETARY_ID}; END`);
  db.run(`CREATE TRIGGER IF NOT EXISTS watch_stop AFTER UPDATE OF status ON sessions
    WHEN NEW.status='stopped' BEGIN DELETE FROM assignment_watch WHERE owner=NEW.id; END`);
  db.run(`CREATE TRIGGER IF NOT EXISTS watch_forget AFTER DELETE ON request_steps
    BEGIN DELETE FROM assignment_watch WHERE task=OLD.id OR step=OLD.id; END`);
  db.run(`CREATE TRIGGER IF NOT EXISTS watch_finished AFTER UPDATE OF state ON request_steps
    WHEN NEW.state NOT IN ('accepted','queued') BEGIN
      UPDATE assignment_watch SET due=unixepoch()*1000+CASE attempts WHEN 0 THEN 60000 WHEN 1 THEN 300000 ELSE 900000 END,
        phase=CASE WHEN NEW.state='cancelled' THEN 'cancelled' ELSE phase END
        WHERE step=NEW.id; END`);
}

type Watch={task:number;step:number;owner:number;phase:string;checkpoint:number|null;attempts:number;due:number;notified:number;state:string;status:string;result:number|null};

export function reconcileAssignments(sessions:Sessions,now=Date.now()) {
  const db=sessions.db;
  const rows=db.query<Watch,[number]>(`SELECT w.*,r.state,r.result,s.status FROM assignment_watch w
    JOIN request_steps r ON r.id=w.step JOIN sessions s ON s.id=w.owner
    JOIN request_steps task ON task.id=w.task JOIN request_steps parent ON parent.id=task.parent
    WHERE w.phase IN ('open','retry','blocked') AND w.due<=? AND NOT w.notified
    AND parent.replaced IS NULL AND parent.verified IS NULL AND parent.state!='cancelled'
    AND s.status!='stopped' AND NOT s.orphaned_worker AND s.node_id IS NULL ORDER BY w.due`).all(now);
  for(const w of rows) {
    try {
      const session=sessions.get(w.owner);
      if(session.revoked || sessions.schedules.cancelled(w.owner)) continue;
      const stuck=w.status==='running' || session.busy;
      if(stuck && now-w.due<3600000) continue;
      if(db.query(`WITH RECURSIVE tree(id) AS (VALUES (?) UNION SELECT s.id FROM sessions s JOIN tree t ON t.id=s.parent_id)
        SELECT 1 WHERE EXISTS(SELECT 1 FROM sessions WHERE id IN tree AND id!=? AND status='running')
        OR EXISTS(SELECT 1 FROM pending_messages WHERE session_id IN tree)
        OR EXISTS(SELECT 1 FROM pending_reports WHERE child_id IN tree OR parent_id IN tree)
        OR EXISTS(SELECT 1 FROM schedules WHERE session_id IN tree AND next_run IS NOT NULL)
        OR EXISTS(SELECT 1 FROM async_jobs WHERE owner IN tree AND (state='waiting' OR notified=0))`).get(w.owner,w.owner)) continue;
      if(stuck || w.attempts>=delays.length || w.phase==='blocked') {
        sessions.get(SECRETARY_ID).ownerReplies.send(-w.task,
          `Не удалось подтвердить результат поручения №${w.task}. Автоматические повторы приостановлены. Проверьте состояние у ответственного.`);
        db.run("UPDATE assignment_watch SET notified=1,phase='blocked' WHERE task=?",[w.task]);
        continue;
      }
      if(w.phase==='open' && ['reported','blocked','limit','cancelled'].includes(w.state)) continue;
      const text=`Проверка поручения №${w.task}. Последняя контрольная точка: ${w.checkpoint ?? 'нет'}. Сначала сверь фактический результат и журнал. Не повторяй команды, отправки, списания и выпуск. Продолжи только с доказанного безопасного шага. При неопределённости остановись и сообщи блокер.`;
      session.enqueueCheck(text,w.step,id=>{
        const claim=db.query(`UPDATE assignment_watch SET step=?,attempts=attempts+1,phase='open',due=?
          WHERE task=? AND step=? AND due<=? AND phase IN ('open','retry')`).run(id,now+delays[w.attempts],w.task,w.step,now);
        if(!claim.changes) throw Error('Проверка уже назначена');
      },ReportRoute.Secretary);
    } catch {
      db.run('UPDATE assignment_watch SET due=?,attempts=min(attempts+1,3) WHERE task=? AND step=?',[now+delays[Math.min(w.attempts,2)],w.task,w.step]);
      console.warn('Не удалось назначить проверку поручения',w.task);
    }
  }
}
