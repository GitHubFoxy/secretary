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
  db.run(`CREATE TRIGGER IF NOT EXISTS watch_resume AFTER UPDATE OF state ON request_steps
    WHEN NEW.kind='resume' AND NEW.state='accepted' BEGIN
      UPDATE assignment_watch SET step=NEW.id,phase='open',due=unixepoch()*1000+60000
      WHERE step=NEW.parent AND owner=NEW.session AND phase IN ('open','retry','review');
    END`);
  db.run(`CREATE TRIGGER IF NOT EXISTS watch_stop AFTER UPDATE OF status ON sessions
    WHEN NEW.status='stopped' BEGIN DELETE FROM assignment_watch WHERE owner=NEW.id; END`);
  db.run(`CREATE TRIGGER IF NOT EXISTS watch_forget AFTER DELETE ON request_steps
    BEGIN DELETE FROM assignment_watch WHERE task=OLD.id OR step=OLD.id; END`);
  db.run(`CREATE TRIGGER IF NOT EXISTS watch_finished AFTER UPDATE OF state ON request_steps
    WHEN NEW.state NOT IN ('accepted','queued') BEGIN
      UPDATE assignment_watch SET due=unixepoch()*1000+CASE attempts WHEN 0 THEN 60000 WHEN 1 THEN 300000 ELSE 900000 END,
        phase=CASE WHEN NEW.state='cancelled' THEN 'cancelled'
          WHEN phase='open' AND NEW.state='blocked' THEN 'waiting'
          WHEN phase='open' AND NEW.state='reported' THEN 'review'
          ELSE phase END
        WHERE step=NEW.id; END`);
}

export function updateAssignment(sessions:Sessions,owner:number,args:Record<string,unknown>) {
  const step=sessions.get(owner).requestSource;
  const {phase,checkpoint}=args;
  if (!step || typeof phase!=='string' || !['retry','waiting','paused','blocked','review'].includes(phase))
    throw Error('Нет текущего поручения или неверное состояние');
  const db=sessions.db;
  if (checkpoint!==undefined && (!Number.isSafeInteger(checkpoint) ||
      !db.query('SELECT 1 FROM events WHERE rowid=? AND session_id=?').get(checkpoint as number,owner)))
    throw Error('Нет такого события проверки');
  const row=db.query(`UPDATE assignment_watch SET phase=?,checkpoint=coalesce(?,checkpoint)
    WHERE step=? AND owner=? AND phase NOT IN ('cancelled','done') AND notified=0
    RETURNING task,phase,checkpoint`).get(phase,(checkpoint as number) ?? null,step,owner);
  if (!row) throw Error('Поручение недоступно');
  return row;
}

type Watch={task:number;step:number;owner:number;phase:string;checkpoint:number|null;attempts:number;due:number;notified:number;state:string;status:string;result:number|null};

export function reconcileAssignments(sessions:Sessions,now=Date.now()) {
  const db=sessions.db;
  const rows=db.query<Watch,[number]>(`SELECT w.*,r.state,r.result,s.status FROM assignment_watch w
    JOIN request_steps r ON r.id=w.step JOIN sessions s ON s.id=w.owner
    JOIN request_steps task ON task.id=w.task JOIN request_steps parent ON parent.id=task.parent
    WHERE w.phase IN ('open','retry','blocked','review') AND w.due<=? AND NOT w.notified
    AND NOT EXISTS (SELECT 1 FROM request_steps receipt WHERE receipt.parent=w.step
      AND receipt.kind='report' AND receipt.state IN ('queued','accepted'))
    AND NOT (w.phase='review' AND EXISTS (SELECT 1 FROM request_steps receipt WHERE receipt.parent=w.step
      AND receipt.kind='report' AND receipt.state IN ('reported','succeeded') AND receipt.result IS NOT NULL))
    AND parent.replaced IS NULL AND parent.verified IS NULL AND parent.state!='cancelled'
    AND s.status!='stopped' AND NOT s.orphaned_worker AND s.node_id IS NULL ORDER BY w.due`).all(now);
  for(const w of rows) {
    try {
      const session=sessions.get(w.owner);
      if(session.revoked || sessions.schedules.cancelled(w.owner)) continue;
      const stuck=w.status==='running' || session.busy;
      if(stuck) {
        const last=db.query('SELECT time FROM events WHERE session_id=? ORDER BY rowid DESC LIMIT 1').get(w.owner) as {time:string}|null;
        if(now-Math.max(w.due,last ? Date.parse(last.time) : 0)<3600000) continue;
      }
      if(db.query(`WITH RECURSIVE tree(id) AS (VALUES (?) UNION SELECT s.id FROM sessions s JOIN tree t ON t.id=s.parent_id)
        SELECT 1 WHERE EXISTS(SELECT 1 FROM sessions WHERE id IN tree AND id!=? AND status='running')
        OR EXISTS(SELECT 1 FROM pending_messages WHERE session_id IN tree)
        OR EXISTS(SELECT 1 FROM pending_reports WHERE child_id IN tree OR parent_id IN tree)
        OR EXISTS(SELECT 1 FROM schedules WHERE session_id IN tree AND cron IS NULL AND next_run IS NOT NULL)
        OR EXISTS(SELECT 1 FROM async_jobs WHERE owner IN tree AND (state='waiting' OR notified=0))`).get(w.owner,w.owner)) continue;
      if(['limit','cancelled','queued'].includes(w.state)) continue;
      if(stuck || w.attempts>=delays.length || w.phase==='blocked') {
        sessions.get(SECRETARY_ID).ownerReplies.send(-w.task,
          `Не удалось подтвердить результат поручения №${w.task}. Автоматические повторы приостановлены. Проверьте состояние у ответственного.`);
        db.run("UPDATE assignment_watch SET notified=1,phase='blocked' WHERE task=?",[w.task]);
        continue;
      }
      const text=`Проверка поручения №${w.task}. Последняя контрольная точка: ${w.checkpoint ?? 'нет'}. Последний итог в своей сессии: событие ${w.result ?? 'отсутствует'}. Сначала сверь фактический результат и журнал. Не повторяй команды, отправки, списания и выпуск. Продолжи только с доказанного безопасного шага. При неопределённости остановись и сохрани состояние через assignment_status. Передай проверенный результат Secretary.`;
      session.enqueueCheck(text,w.step,id=>{
        const claim=db.query(`UPDATE assignment_watch SET step=?,attempts=attempts+1,phase='open',due=?
          WHERE task=? AND step=? AND due<=? AND phase IN ('open','retry','review')`).run(id,now+delays[w.attempts],w.task,w.step,now);
        if(!claim.changes) throw Error('Проверка уже назначена');
      },ReportRoute.Secretary);
    } catch {
      db.run('UPDATE assignment_watch SET due=?,attempts=min(attempts+1,3) WHERE task=? AND step=?',[now+delays[Math.min(w.attempts,2)],w.task,w.step]);
      console.warn('Не удалось назначить проверку поручения',w.task);
    }
  }
}
