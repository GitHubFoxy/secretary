import type {Origin} from './commitments';
import {eventById,parseEventRow} from './event-archive';
import {agentAnswer} from './chat';
import type {Database} from 'bun:sqlite';
import type {Sessions} from './sessions';
import {observeUpdate} from './update-receipt';
import {SECRETARY_ID} from './session-id';

const heldPhases="'paused','waiting','blocked','cancelled'";
const delays=[60_000,300_000,900_000];
const backoff=delays.map((ms,i)=>`WHEN ${i} THEN ${ms}`).join(' ');
export const phases=['update','retry','waiting','paused','blocked','review'];

// The ledger is independent of active_turns. Never adopt historical sends on upgrade.
export function prepareWatch(db:Database) {
  db.run(`CREATE TABLE IF NOT EXISTS assignment_watch(
    task INTEGER PRIMARY KEY, step INTEGER UNIQUE NOT NULL, owner INTEGER NOT NULL,
    phase TEXT NOT NULL DEFAULT 'open', checkpoint TEXT, attempts INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL, notified INTEGER NOT NULL DEFAULT 0)`);
  // The retired step remains identifiable even if an earlier Specialist is deleted.
  db.run('CREATE TABLE IF NOT EXISTS assignment_retired(step INTEGER PRIMARY KEY)');
  db.transaction(()=>{
    if (!db.query("SELECT 1 FROM pragma_table_info('assignment_watch') WHERE name='failures'").get()) {
      db.run('ALTER TABLE assignment_watch ADD COLUMN failures INTEGER NOT NULL DEFAULT 0');
      db.run('UPDATE assignment_watch SET checkpoint=NULL');
    }
    if (!db.query("SELECT 1 FROM pragma_table_info('assignment_watch') WHERE name='root'").get()) {
      db.run('ALTER TABLE assignment_watch ADD COLUMN root INTEGER');
      db.run('UPDATE assignment_watch SET root=(SELECT parent FROM request_steps WHERE id=task)');
    }
    if (db.query("SELECT 1 FROM sqlite_schema WHERE name='lost_assignments'").get()) {
      db.run(`INSERT OR IGNORE INTO assignment_watch(task,root,step,owner,due)
        SELECT task,parent,-task,${SECRETARY_ID},due FROM lost_assignments`);
      db.run('DROP TABLE lost_assignments');
    }
    db.run(`CREATE TABLE IF NOT EXISTS release_wait(
      step INTEGER PRIMARY KEY, ticket TEXT UNIQUE NOT NULL,
      restarted INTEGER NOT NULL DEFAULT 0, verified INTEGER NOT NULL DEFAULT 0,
      revision TEXT NOT NULL)`);
    // Old Hosts dispatch on update_wait.verified without checking the running release.
    // They recreate that table on startup, which also fences a return to this version.
    if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='update_wait'").get()) {
      db.run('DROP TRIGGER IF EXISTS update_wait_changed');
      db.run('DROP TRIGGER IF EXISTS update_wait_closed');
      db.run('UPDATE release_wait SET verified=0,restarted=0');
      if (!db.query("SELECT 1 FROM pragma_table_info('update_wait') WHERE name='revision'").get())
        db.run("ALTER TABLE update_wait ADD COLUMN revision TEXT");
      db.run(`INSERT INTO release_wait(step,ticket,revision)
        SELECT step,ticket,coalesce(revision,'') FROM update_wait`);
      db.run('DROP TABLE update_wait');
    }
    observeUpdate(db);
    db.run(`CREATE TRIGGER IF NOT EXISTS release_wait_changed AFTER UPDATE OF phase,step,owner ON assignment_watch
      WHEN NEW.phase!='waiting' OR OLD.step!=NEW.step OR OLD.owner!=NEW.owner
      BEGIN DELETE FROM release_wait WHERE step=OLD.step; END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS release_wait_closed AFTER DELETE ON assignment_watch
      BEGIN DELETE FROM release_wait WHERE step=OLD.step; END`);
    // Older queues tracked the report parent but lacked the dispatch and rollback guards.
    // A retired or deleted parent fails canDispatch, preserving a cancellation receipt.
    db.run(`UPDATE pending_messages AS m
      SET images=json_set(m.images,'$.assignmentTask',coalesce(w.task,r.parent),'$.isolated',json('true'))
      FROM request_steps r LEFT JOIN assignment_watch w ON w.step=r.parent
      WHERE m.session_id=${SECRETARY_ID} AND r.id=m.id AND r.session=m.session_id
        AND r.kind='report' AND r.parent IS NOT NULL AND json_extract(m.images,'$.assignmentTask') IS NULL
        AND (w.task IS NOT NULL OR EXISTS (SELECT 1 FROM assignment_retired WHERE step=r.parent)
          OR NOT EXISTS (SELECT 1 FROM request_steps WHERE id=r.parent))`);
    for (const name of ['accept','resume','stop','forget','finished','hold','schedule','lost','advance','close']) db.run('DROP TRIGGER IF EXISTS watch_'+name);
    db.run(`CREATE TRIGGER watch_accept AFTER UPDATE OF state ON request_steps
      WHEN NEW.kind='send' AND NEW.state='accepted' AND OLD.state='queued'
      BEGIN
        UPDATE assignment_watch SET step=NEW.id,owner=NEW.session,
          checkpoint=CASE WHEN owner=NEW.session THEN checkpoint END,
          phase=CASE WHEN phase IN ('open','review','retry') THEN 'open' ELSE phase END,
          due=unixepoch()*1000+${delays[0]}
          WHERE step=(SELECT CASE WHEN kind='report' THEN parent WHEN kind='resume' THEN id END
            FROM request_steps WHERE id=NEW.parent AND session=${SECRETARY_ID});
        INSERT OR IGNORE INTO assignment_watch(task,root,step,owner,due)
          SELECT NEW.id,NEW.parent,NEW.id,NEW.session,unixepoch()*1000+${delays[0]}
          FROM request_steps p WHERE p.id=NEW.parent AND p.session=${SECRETARY_ID}
          AND NEW.session!=${SECRETARY_ID};
      END`);
    db.run(`CREATE TRIGGER watch_resume AFTER UPDATE OF state ON request_steps
      WHEN NEW.kind='resume' AND NEW.state='accepted' BEGIN
        UPDATE assignment_watch SET step=NEW.id,
          phase=CASE WHEN phase IN ('retry','review') OR (phase='waiting' AND EXISTS(
            SELECT 1 FROM release_wait WHERE step=NEW.parent AND verified=1 AND restarted=1))
            THEN 'open' ELSE phase END,
          due=unixepoch()*1000+${delays[0]}
        WHERE step=NEW.parent AND owner=NEW.session;
      END`);
    db.run(`CREATE TRIGGER watch_advance AFTER UPDATE OF step ON assignment_watch
      WHEN OLD.step!=NEW.step BEGIN
        INSERT OR IGNORE INTO assignment_retired SELECT OLD.step WHERE OLD.step>0;
        UPDATE schedules SET continuation=NEW.step WHERE continuation=OLD.step
          AND NEW.owner=OLD.owner AND EXISTS(SELECT 1 FROM request_steps WHERE id=NEW.step AND kind='resume');
        DELETE FROM schedules WHERE continuation=OLD.step;
      END`);
    db.run(`CREATE TRIGGER watch_close AFTER DELETE ON assignment_watch BEGIN
      INSERT OR IGNORE INTO assignment_retired SELECT OLD.step WHERE OLD.step>0;
      DELETE FROM schedules WHERE continuation=OLD.step;
    END`);
    db.run(`CREATE TRIGGER watch_stop AFTER UPDATE OF status ON sessions
      WHEN NEW.status='stopped' BEGIN DELETE FROM assignment_watch WHERE owner=NEW.id; END`);
    db.run(`CREATE TRIGGER watch_lost BEFORE DELETE ON sessions BEGIN
      UPDATE assignment_watch SET owner=${SECRETARY_ID},step=-task,checkpoint=NULL,
        due=unixepoch()*1000+${delays[0]} WHERE owner=OLD.id;
    END`);
    db.run(`CREATE TRIGGER watch_forget AFTER DELETE ON request_steps
      BEGIN
        UPDATE assignment_watch SET step=-task WHERE owner=${SECRETARY_ID} AND step=OLD.id AND OLD.kind='resume';
        DELETE FROM assignment_watch WHERE root=OLD.id OR step=OLD.id;
        DELETE FROM assignment_retired WHERE step=OLD.id;
      END`);
    db.run(`CREATE TRIGGER watch_finished AFTER UPDATE OF state ON request_steps
      WHEN NEW.state NOT IN ('accepted','queued') BEGIN
        UPDATE assignment_watch SET due=unixepoch()*1000+CASE attempts ${backoff} ELSE ${delays.at(-1)} END,
          phase=CASE WHEN NEW.state='cancelled' THEN 'cancelled'
            WHEN phase='open' AND NEW.state='blocked' THEN 'blocked'
            WHEN phase='open' AND NEW.state='reported' THEN 'review'
            ELSE phase END
          WHERE step=NEW.id; END`);
    // Older Hosts know nothing about pauses. Never leave an executable continuation on rollback.
    db.run(`CREATE TRIGGER watch_hold AFTER UPDATE OF phase ON assignment_watch
      WHEN NEW.phase IN (${heldPhases}) BEGIN
        DELETE FROM schedules WHERE continuation=NEW.step;
      END`);
    db.run(`CREATE TRIGGER watch_schedule BEFORE INSERT ON schedules
      WHEN EXISTS(SELECT 1 FROM assignment_watch WHERE step=NEW.continuation
        AND phase IN (${heldPhases}))
      BEGIN SELECT RAISE(ABORT,'Продолжение приостановлено'); END`);
    db.run(`DELETE FROM schedules WHERE continuation IN
      (SELECT step FROM assignment_watch WHERE phase IN (${heldPhases}))`);
  })();
}

// Only a directly accepted Owner input can override a pause.
export function assignmentDecision(db:Database,text:string) {
  const match=/^(Приостановить|Продолжить|Отменить) поручение №([1-9]\d{0,14})[.!]?$/iu.exec(text.trim());
  if (!match) return;
  const phase=match[1].toLowerCase()==='продолжить' ? 'retry' : match[1].toLowerCase()==='приостановить' ? 'paused' : 'cancelled';
  db.run(`UPDATE assignment_watch SET phase=?,due=?,attempts=0,failures=0,notified=0
    WHERE task=? AND phase!='cancelled' AND (?!='retry' OR phase IN ('waiting','paused','blocked'))`,
    [phase,Date.now()+delays[0],Number(match[2]),phase]);
}

export function updateAssignment(sessions:Sessions,owner:number,args:Record<string,unknown>) {
  const step=sessions.get(owner).requestSource;
  const {phase,checkpoint}=args;
  if (!step || typeof phase!=='string' || !phases.includes(phase))
    throw Error('Нет текущего поручения или неверное состояние');
  const db=sessions.db;
  if (checkpoint!==undefined && (typeof checkpoint!=='string' || !db.query(`
    SELECT 1 FROM job_tests t JOIN async_jobs j ON j.id=t.id JOIN assignment_watch w ON w.owner=j.owner
    JOIN request_steps r ON r.id=w.step WHERE j.id=? AND j.owner=? AND w.step=?
    AND json_extract(j.route,'$.assignmentStep')=w.step AND j.created>=r.created AND j.finished IS NOT NULL AND t.code=0`).get(checkpoint,owner,step)))
    throw Error('Нужен успешный тест текущего поручения');
  return db.transaction(()=>{
    if (phase==='update') {
      if (typeof args.revision!=='string' || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(args.revision))
        throw Error('Нужен полный SHA выпуска');
      // The MCP response may have been lost after the hold committed.
      const existing=db.query(`SELECT w.task,w.checkpoint,u.ticket FROM assignment_watch w
        JOIN release_wait u ON u.step=w.step
        WHERE w.step=? AND w.owner=? AND w.phase='waiting' AND u.revision=?`).get(step,owner,args.revision);
      if (existing) return {...existing,phase};
    }
    const ticket=phase==='update' ? crypto.randomUUID() : undefined;
    // Older Hosts must also treat this as a hold, never an ordinary retry.
    const row=db.query(`UPDATE assignment_watch SET phase=?,checkpoint=coalesce(?,checkpoint)
      WHERE step=? AND owner=? AND phase IN ('open','retry','review') AND notified=0
      RETURNING task,phase,checkpoint`).get(ticket ? 'waiting' : phase,(checkpoint as string) ?? null,step,owner);
    if (!row) throw Error('Поручение недоступно');
    if (!ticket) return row;
    db.run('INSERT INTO release_wait(step,ticket,revision) VALUES(?,?,?)',[step,ticket,args.revision as string]);
    return {...row,phase,ticket};
  })();
}

type Watch={ticket:string|null;task:number;root:number;step:number;owner:number;phase:string;checkpoint:string|null;attempts:number;failures:number;due:number;notified:number;state:string;status:string;harness:string;result:number|null};

// Live reports never replace the Owner's requestSource. Only an explicit steer
// back to the same Specialist can continue a report accepted under that request.
export function holdsSchedule(db:Database,step:number) {
  return !!db.query(`SELECT 1 FROM assignment_watch w WHERE step=?
        AND (phase IN (${heldPhases})
          OR EXISTS(SELECT 1 FROM pending_messages WHERE json_extract(images,'$.assignmentTask')=w.task)
          OR EXISTS(SELECT 1 FROM request_steps r JOIN request_steps n ON n.parent=r.id
          WHERE r.kind='report' AND r.parent=w.step AND n.kind='send' AND n.state='queued'))`).get(step);
}

export function assignmentOrigin(db:Database,session:number,origin:Origin|undefined,steer:boolean) {
  let assignmentTask:number|undefined;
  if (origin?.kind==='send' && steer)
    origin={kind:'send',parent:steerParent(db,origin.parent,session)};
  if (origin?.kind==='resume' || origin?.kind==='send')
    assignmentTask=continuationTask(db,origin.kind,origin.parent);
  if (origin?.kind==='report' && session===SECRETARY_ID)
    assignmentTask=db.query<{task:number},[string]>(`
      SELECT w.task FROM request_steps source JOIN assignment_watch w ON w.step=source.id
      WHERE source.report=?`).get(origin.report)?.task;
  if (origin?.kind==='resume' && origin.parent<0) {
    const rowRoot=db.query<{root:number},[number,number]>(
      'SELECT root FROM assignment_watch WHERE step=? AND owner=?').get(origin.parent,session);
    if (!rowRoot) throw Error('Нет поручения для восстановления');
    origin={kind:'resume',parent:rowRoot.root};
  }
  return {assignmentTask,origin};
}

export function canSteerReport(db:Database,session:number,task:number,message:number,turn:number) {
    return canDispatch(db, session, task, message) &&
      !!db.query(`SELECT 1 FROM assignment_watch w
        JOIN request_steps root ON root.id=w.root AND root.session=? AND root.turn_id=?
        JOIN request_steps child ON child.id=w.step AND child.session=w.owner
        JOIN request_steps receipt ON receipt.parent=child.id AND receipt.session=root.session
        WHERE w.task=? AND root.state='accepted' AND root.kind='request'
          AND receipt.id=? AND receipt.kind='report' AND receipt.state='queued'`)
        .get(session, turn, task, message);
}

function steerParent(db:Database, root:number, owner:number) {
  const matches=db.query<{receipt:number|null},[number,number]>(`
    SELECT r.id AS receipt FROM assignment_watch w
    JOIN request_steps p ON p.id=w.root AND p.session=${SECRETARY_ID} AND p.kind='request' AND p.state='accepted'
    JOIN request_steps child ON child.id=w.step AND child.session=w.owner
    LEFT JOIN request_steps r ON r.parent=child.id AND r.session=p.session AND r.turn_id=p.turn_id
      AND r.kind='report' AND r.state='accepted'
    WHERE w.root=? AND w.owner=? ORDER BY r.id DESC LIMIT 2`).all(root,owner);
  if (!matches[0]?.receipt) return root;
  if (matches.length!==1) throw Error('Несколько поручений у одного исполнителя. Уточните поручение перед продолжением.');
  return matches[0].receipt;
}

function continuationTask(db:Database,kind:'send'|'resume',parent:number) {
  const source=kind==='resume' ? parent : db.query<{step:number},[number]>(`
    SELECT CASE WHEN kind='report' THEN parent WHEN kind='resume' THEN id END AS step
    FROM request_steps WHERE id=? AND session=${SECRETARY_ID}`).get(parent)?.step;
  if (!source) return;
  const row=db.query<{task:number},[number]>('SELECT task FROM assignment_watch WHERE step=?').get(source);
  if (!row && db.query(`SELECT 1 FROM request_steps WHERE id=?
    AND NOT EXISTS (SELECT 1 FROM assignment_retired WHERE step=request_steps.id)`).get(source)) return;
  if (!row || db.query(`SELECT 1 FROM pending_messages
      WHERE json_extract(images,'$.assignmentTask')=? LIMIT 1`).get(row.task))
    throw Error('У поручения уже есть продолжение. Сверьте его состояние перед передачей.');
  return row.task;
}

export function canDispatch(db:Database,owner:number,task:number,message:number) {
  return !!db.query(`SELECT 1 FROM assignment_watch w JOIN request_steps p ON p.id=w.root
    JOIN request_steps m ON m.id=? AND m.session=?
    LEFT JOIN pending_messages q ON q.id=m.id
    WHERE w.task=? AND CASE WHEN json_extract(q.images,'$.updateTicket') IS NOT NULL
      THEN w.phase='waiting' AND m.kind='resume' AND w.owner=m.session AND EXISTS(
        SELECT 1 FROM release_wait WHERE step=w.step AND verified=1 AND restarted=1
          AND ticket=json_extract(q.images,'$.updateTicket'))
      ELSE (w.phase IN ('open','retry','review') OR
        (w.phase='blocked' AND m.kind='report' AND m.parent=w.step
          AND m.session=${SECRETARY_ID} AND p.session=m.session AND EXISTS(
            SELECT 1 FROM request_steps child WHERE child.id=w.step AND child.session=w.owner
            AND child.report IS NOT NULL))) END
    AND (m.id=w.step OR m.parent=w.step OR (m.kind='send' AND EXISTS(
      SELECT 1 FROM request_steps receipt WHERE receipt.id=m.parent AND receipt.parent=w.step AND receipt.kind='report')))
    AND p.replaced IS NULL AND p.verified IS NULL AND p.state!='cancelled'`).get(message,owner,task);
}

// Resolve evidence at dispatch, after the forgetting boundary. Never persist a copy in the queue.
export function checkEvidence(db:Database,owner:number,step:number,after:number) {
  const row=db.query<{result:number|null;file:string|null},[number,number]>(`
    SELECT original.result,t.file FROM assignment_watch w
    JOIN request_steps original ON original.id=w.step
    LEFT JOIN job_tests t ON t.id=w.checkpoint AND t.code=0
    WHERE w.owner=? AND w.task=?`).get(owner,step);
  if (!row) return;
  const event = row.result && row.result > after ? eventById(db, row.result) : null;
  const report = event?.session_id === owner ? agentAnswer(parseEventRow(event)) : undefined;
  return JSON.stringify({test:row.file,report:report?.slice(-2500)});
}

export function reconcileAssignments(sessions:Sessions,now=Date.now()) {
  const db=sessions.db;
  const parked=db.query<{owner:number;id:number},[]>(`SELECT w.owner,q.id FROM release_wait u
    JOIN assignment_watch w ON w.step=u.step AND w.phase='waiting'
    JOIN request_steps m ON m.parent=w.step AND m.kind='resume' AND m.state='queued'
    JOIN pending_messages q ON q.id=m.id AND q.session_id=w.owner
    WHERE u.verified=1 AND u.restarted=1 AND json_extract(q.images,'$.updateTicket')=u.ticket`).all();
  for (const {owner,id} of parked) {
    const session=sessions.get(owner);
    if (session.queue.releaseVerified(id)) session.resumePending(true);
  }
  const rows=db.query<Watch,[number,number]>(`SELECT w.*,u.ticket,r.state,r.result,s.status,s.harness FROM assignment_watch w
    LEFT JOIN release_wait u ON u.step=w.step AND u.verified=1 AND u.restarted=1
    LEFT JOIN request_steps r ON r.id=w.step JOIN sessions s ON s.id=w.owner
    JOIN request_steps parent ON parent.id=w.root
    WHERE ((w.phase IN ('open','retry','blocked','review') AND w.due<=?)
      OR (w.phase='waiting' AND u.ticket IS NOT NULL AND r.state IN ('silent','reported','unknown')
        AND (w.failures=0 OR w.due<=?))) AND NOT w.notified
    AND NOT EXISTS (SELECT 1 FROM request_steps receipt WHERE receipt.parent=w.step
      AND receipt.kind='report' AND (receipt.state IN ('queued','accepted') OR EXISTS(
        SELECT 1 FROM request_steps follow WHERE follow.parent=receipt.id AND follow.kind='send' AND follow.state='queued')))
    AND NOT EXISTS (SELECT 1 FROM request_steps next WHERE next.parent=w.step
      AND next.kind='resume' AND next.state IN ('queued','accepted'))
    AND parent.replaced IS NULL AND parent.verified IS NULL AND parent.state!='cancelled'
    AND s.status!='stopped' AND NOT s.orphaned_worker AND s.node_id IS NULL ORDER BY w.due`).all(now,now);
  for(const w of rows) {
    let dispatching=false;
    try {
      const session=sessions.get(w.owner);
      if(session.revoked || sessions.schedules.cancelled(w.owner)) continue;
      const busy=w.status==='running' || session.busy;
      if(busy || session.queue?.length) continue;
      if(w.owner!==SECRETARY_ID && w.phase!=='blocked' && db.query(`WITH RECURSIVE tree(id) AS (VALUES (?) UNION SELECT s.id FROM sessions s JOIN tree t ON t.id=s.parent_id)
        SELECT 1 WHERE EXISTS(SELECT 1 FROM sessions WHERE id IN tree AND id!=? AND status='running')
        OR EXISTS(SELECT 1 FROM pending_messages WHERE session_id IN tree)
        OR EXISTS(SELECT 1 FROM pending_reports WHERE child_id IN tree OR parent_id IN tree)
        OR EXISTS(SELECT 1 FROM schedules WHERE continuation=? AND cron IS NULL AND next_run IS NOT NULL)
        OR EXISTS(SELECT 1 FROM async_jobs WHERE owner IN tree AND (state='waiting' OR notified=0))`).get(w.owner,w.owner,w.step)) continue;
      if(['cancelled','queued'].includes(w.state)) continue;
      const interrupted=w.state==='unknown';
      const why = w.failures>=delays.length ? 'Не удалось сохранить сверку в очереди'
        : (!w.ticket || interrupted) && w.owner!==SECRETARY_ID && w.harness!=='codex' ? 'Исполнитель не поддерживает изолированную сверку'
        : w.state==='limit' ? 'Исполнитель достиг лимита'
        : w.phase==='blocked' ? 'Исполнитель сообщил о препятствии'
        : !w.ticket && w.attempts>=delays.length ? 'Проверки не подтвердили результат' : null;
      if (why) {
        sessions.get(SECRETARY_ID).ownerReplies.send(-w.task,
          `Поручение №${w.task}. ${why}. Автоповторы остановлены. Подробности в чате №${w.owner}.`);
        db.run("UPDATE assignment_watch SET notified=1,phase='blocked' WHERE task=?",[w.task]);
        continue;
      }
      if (w.ticket) {
        dispatching=true;
        const text=interrupted
          ? `Ход поручения №${w.task} прерван до фиксации ответа. Обновление проверено установщиком. Только сверь локальные свидетельства и сообщи Secretary следующий безопасный шаг. Не повторяй установку, команды и отправки.`
          : `Обновление проверено установщиком. Продолжи поручение №${w.task} с последней проверенной точки (${w.checkpoint ?? 'см. историю'}). Сначала сверь результат. Не повторяй установку, команды и отправки.`;
        session.enqueueAssignment(interrupted ? 'check' : 'continue',text,w.step,id=>{
          const claim=db.query(`UPDATE assignment_watch SET failures=0,attempts=0,due=?
            WHERE task=? AND step=? AND owner=? AND phase='waiting'
            AND EXISTS (SELECT 1 FROM release_wait WHERE step=? AND ticket=? AND verified=1 AND restarted=1)`)
            .run(now+delays[0],w.task,w.step,w.owner,w.step,w.ticket);
          if (!claim.changes) throw Error('Ожидание обновления уже закрыто');
          db.run("UPDATE pending_messages SET images=json_set(images,'$.updateTicket',?) WHERE id=?",[w.ticket,id]);
        });
        continue;
      }
      const text=w.owner===SECRETARY_ID
        ? `Исполнитель поручения №${w.task} удалён. Проверь результат просьбы №${w.root}. Возьми ответственность за оставшуюся работу. Не повторяй исходное действие и не восстанавливай удалённые данные.`
        : `Проверка поручения №${w.task}. Последняя контрольная точка: ${w.checkpoint ?? 'нет'}. Последний итог в своей сессии: событие ${w.result ?? 'отсутствует'}. Сначала сверь фактический результат и журнал. Не повторяй команды, отправки, списания и выпуск. Разрешена только проверка локальных свидетельств. Передай Secretary проверенные факты и следующий безопасный шаг. Если данных нет, укажи, что мешает проверке.`;
      dispatching=true;
      session.enqueueAssignment('check',text,w.step,id=>{
        const claim=db.query(`UPDATE assignment_watch SET step=CASE WHEN step<0 THEN ? ELSE step END,failures=0,attempts=attempts+1,phase='open',due=?
          WHERE task=? AND step=? AND due<=? AND phase IN ('open','retry','review')`).run(id,now+delays[w.attempts],w.task,w.step,now);
        if(!claim.changes) throw Error('Проверка уже назначена');
      });
    } catch (error) {
      db.run('UPDATE assignment_watch SET due=?,failures=failures+? WHERE task=? AND step=?',
        [now+delays[Math.min(w.failures,delays.length-1)],Number(dispatching),w.task,w.step]);
      console.warn('Не удалось назначить проверку поручения',w.task,error instanceof Error ? error.name : 'unknown');
    }
  }
}
