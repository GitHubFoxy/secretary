import {preference} from './preference';
import type { Database } from 'bun:sqlite';
import { SECRETARY_ID } from './session-id';
import { eventsByRowids, parseEventRow } from './event-archive';

// Only references. Text stays in events, under its original visibility and forgetting boundary.
export function prepareCommitments(db: Database) {
  db.run(`CREATE TABLE IF NOT EXISTS request_steps (
    id INTEGER PRIMARY KEY, session INTEGER NOT NULL, parent INTEGER, kind TEXT NOT NULL,
    created INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'queued', input INTEGER,
    turn_id INTEGER, result INTEGER, report TEXT, schedule INTEGER, promise INTEGER, rejected INTEGER, verified INTEGER, deployed INTEGER, replaced INTEGER
  )`);
  db.run("CREATE INDEX IF NOT EXISTS request_root ON request_steps(id) WHERE kind='request'");
  db.run('CREATE INDEX IF NOT EXISTS request_parent ON request_steps(parent)');
  db.run('CREATE INDEX IF NOT EXISTS request_turn ON request_steps(turn_id)');
  db.run('CREATE INDEX IF NOT EXISTS request_report ON request_steps(report) WHERE report IS NOT NULL');
  db.run(`CREATE TRIGGER IF NOT EXISTS request_delete AFTER DELETE ON sessions BEGIN
    DELETE FROM request_steps WHERE session=OLD.id;
  END`);
}

export type Origin = {kind:'request'} | {kind:'send'|'resume'|'limit_notice'; parent:number} | {kind:'report'; report:string};

export function track(db:Database, id:number, session:number, created:number, origin:Origin) {
  if (origin.kind === 'request') {
    if (session === SECRETARY_ID) db.run("INSERT INTO request_steps(id,session,created,kind) VALUES (?,?,?,'request')",[id,session,created]);
    return;
  }
  const parent = origin.kind === 'report'
    ? (db.query('SELECT id FROM request_steps WHERE report=? ORDER BY id LIMIT 1').get(origin.report) as {id:number}|null)?.id
    : origin.parent;
  if (parent) db.run(`INSERT INTO request_steps(id,session,created,kind,parent)
    SELECT ?,?,?,?,id FROM request_steps WHERE id=?`,[id,session,created,origin.kind,parent]);
}

export function finishStep(db:Database, turn:number, state:string, cursor:number|undefined, answer:string, latest = turn) {
  const promised = /(?:^|\s)(?:передам|поручу|делегирую|отправлю специалисту)(?:\s|[,.!]|$)/iu.test(answer);
  db.run("UPDATE request_steps SET state=?,result=?,promise=(id=? AND ?) WHERE turn_id=? AND state='accepted'",
    [state,cursor ?? null,latest,Number(promised),turn]);
}

// Only a separate, accepted Owner message can attest success. Never parse agent reports as proof.
export function attest(db:Database, text:string, event:number, id:number) {
  const match = /^(Проверено|Выложено|Заменяю) по просьбе №([1-9]\d{0,14})[.!]?$/iu.exec(text.trim());
  if (!match) return;
  const field = match[1].toLowerCase()==='проверено' ? 'verified' : match[1].toLowerCase()==='выложено' ? 'deployed' : 'replaced';
  db.run(`UPDATE request_steps SET ${field}=? WHERE id=? AND id<? AND kind='request' AND turn_id IS NOT NULL AND input<?`,
    [event,Number(match[2]),id,event]);
}

function* preferenceSources(db: Database) {
  let matched = 0;
  let cursor = Number.MAX_SAFE_INTEGER;
  while (matched < 100) {
    const steps = db.query<{ id: number; session: number; input: number }, [number]>(`
      SELECT id, session, input FROM request_steps
      WHERE session=${SECRETARY_ID} AND kind='request' AND state IN ('reported','succeeded') AND turn_id IS NOT NULL AND input IS NOT NULL AND id < ?
      ORDER BY id DESC LIMIT 64`).all(cursor);
    if (!steps.length) break;
    cursor = steps[steps.length - 1].id;
    const rows = eventsByRowids(db, steps.map(step => step.input));
    for (const step of steps) {
      const row = rows.get(step.input);
      if (!row || row.session_id !== step.session) continue;
      const event = parseEventRow(row);
      if (event?.queueId !== step.id) continue;
      if (event?.summaryPilot === 1 || event?.summaryPilot === true) continue;
      yield {text:event?.message?.content, cursor:step.input};
      matched++;
      if (matched >= 100) break;
    }
    if (steps.length < 64) break;
  }
}

export function dismissPreference(db:Database,value:string) {
  db.transaction(()=>{
    for(const {text,cursor} of preferenceSources(db)) {
      if(typeof text==='string' && preference(text)?.value===value)
        db.run('INSERT OR IGNORE INTO dismissed_preferences(cursor) VALUES (?)',[cursor]);
    }
  })();
}

export function preferences(db: Database) {
  const counts = new Map<string,{value:string;count:number}>();
  const ignored=db.query('SELECT 1 FROM dismissed_preferences WHERE cursor=?');
  for (const {text,cursor} of preferenceSources(db)) {
    if (ignored.get(cursor)) continue;
    const candidate=typeof text==='string' && preference(text);
    if (!candidate) continue;
    const entry=counts.get(candidate.value) ?? {value:text.trim(), count:0};
    entry.count++;
    counts.set(candidate.value,entry);
  }
  return [...counts.values()].filter(item=>item.count>=2).map(({value})=>({value})).slice(0,5);
}

type Step = {
  promise:number; rejected:number|null; verified:number|null; deployed:number|null; replaced:number|null;
  id:number; session:number; parent:number|null; kind:string; created:number; state:string;
  input:number|null; result:number|null; turn_id:number|null; schedule:number|null; text:string|null; pending:number|null};

export function weekly(db: Database, after:number, before = Number.MAX_SAFE_INTEGER, now = Date.now()) {
  if (!Number.isSafeInteger(before) || before < 1) throw new Error('Некорректный курсор');
  const rows = db.query<Step,[number,number,number]>(`WITH RECURSIVE tree(id) AS (
    SELECT id FROM (SELECT id FROM request_steps WHERE kind='request' AND created>=? AND id<?
      AND (input>? OR input IS NULL) ORDER BY id DESC LIMIT 30)
    UNION ALL SELECT s.id FROM request_steps s JOIN tree t ON s.parent=t.id
  )
  SELECT s.id,s.session,s.parent,s.kind,s.created,s.state,s.input,s.result,s.turn_id,s.schedule,s.promise,s.rejected,s.verified,s.deployed,s.replaced,
    NULL AS text,
    p.in_flight AS pending
  FROM tree JOIN request_steps s ON tree.id=s.id JOIN sessions a ON a.id=s.session
  LEFT JOIN pending_messages p ON p.id=s.id
  WHERE a.hidden=0 AND (s.input IS NULL OR s.input>coalesce(
    (SELECT after_event FROM fact_bindings WHERE session_id=s.session),0))
  ORDER BY s.id`).all(now-7*86400000,before,after);
  const needed = rows.filter(row => row.kind === 'request' && row.turn_id !== null && row.input !== null);
  const events = eventsByRowids(db, needed.map(row => row.input!));
  for (const row of needed) {
    const eventRow = events.get(row.input!);
    if (!eventRow || eventRow.session_id !== row.session) continue;
    const event = parseEventRow(eventRow);
    if (event?.queueId !== row.id) continue;
    if (event?.summaryPilot === 1 || event?.summaryPilot === true) continue;
    row.text = (event?.message?.content ?? null) as string | null;
  }
  const visible = new Set<number>();
  const steps = rows.filter(row => {
    if (row.parent && !visible.has(row.parent)) return false;
    visible.add(row.id);
    return true;
  });
  const children = new Set(steps.map(s=>s.parent));
  const sent = new Set(steps.filter(s=>s.kind==='send').map(s=>s.parent));
  const returned = new Set(steps.filter(s=>s.kind==='report').map(s=>s.parent));
  const requests = steps.filter(s=>s.kind==='request');
  const failures = new Map<number,Set<number>>();
  for (const s of steps) {
    if (!['failed','blocked','limit'].includes(s.state)) continue;
    const attempts = failures.get(s.session) ?? new Set<number>();
    attempts.add(s.turn_id ?? s.id);
    failures.set(s.session,attempts);
  }
  return {
    repeatedFailures:[...failures].filter(([,ids])=>ids.size>=2).map(([session,ids])=>({session,turns:[...ids]})),
    scope:'Только зарегистрированные обращения с момента включения учёта. Время в мс UTC, input и result — номера событий.',
    before: requests.length===30 ? requests[0].id : null,
    steps: steps.map(({pending,...s})=>{
      const state = s.state==='queued' ? pending===1 ? 'dispatching' : pending===0 ? 'queued' : 'unknown' : s.state;
      const deployment = /выкати|вылож|разверни|задеплой|деплой|выкладк|deploy|на рабочий host/iu.test(s.text ?? '');
      const outcome = s.replaced ? 'superseded' : s.verified && (!deployment || s.deployed) ? 'succeeded' : undefined;
      const gap = outcome || state==='cancelled' ? undefined
        : ['queued','dispatching','accepted'].includes(state) ? (now-s.created>30*60000 ? 'stalled' : undefined)
        : s.promise && !sent.has(s.id) ? 'promise_without_send'
        : s.rejected && !children.has(s.id) ? 'send_rejected'
        : s.kind==='send' && state==='reported' && !returned.has(s.id) ? 'missing_return'
        : deployment && !s.deployed ? 'deployment_unconfirmed'
        : s.kind==='request' && state==='reported' && !s.verified ? 'verification_unconfirmed'
        : !children.has(s.id) && state==='silent' ? 'no_result'
        : undefined;
      return {...s,text:s.text?.slice(0,500) ?? null,state,outcome,gap};
    }),
  };
}
