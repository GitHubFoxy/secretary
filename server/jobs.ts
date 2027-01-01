import {productionParent, runTest, validateTest} from './job-runner';
import type { Database } from 'bun:sqlite';
import type { Session } from './session';

const day = 86_400_000;
type Job = {
  id: string; owner: number; target: number | null; duration: number; created: number;
  state: string; finished: number | null; route: string; notified: number;
};

export const jobTools = [
  {
    name: 'job_start',
    description: 'Однократно дождаться конца текущего хода прямого локального исполнителя (target) или таймера без target. Событие придёт само. Если осталось только ждать, заверши ход NO_REPLY. Не опрашивай и не заменяй обычные отчёты таймером. При повторе сохрани UUID. В проверенном Codex вместо target укажи test (путь к одному файлу *.test.ts или *.test.js) для bun test из HEAD без сети и незакоммиченных изменений. Результат через job_read.',
    inputSchema: { type:'object', additionalProperties:false, required:['id','seconds'], properties:{
      id:{type:'string',format:'uuid'}, seconds:{type:'integer',minimum:1,maximum:1800}, target:{type:'integer',minimum:1}, test:{type:'string'},
    }},
  },
  {
    name:'job_read', description:'Проверить своё ожидание по UUID по запросу или при восстановлении.',
    inputSchema:{ type:'object', additionalProperties:false, required:['id'], properties:{id:{type:'string',format:'uuid'}} },
  },
];

export class Jobs {
  private runs = new Map<string,{owner:number; controller:AbortController}>();
  private expiry?: ReturnType<typeof setTimeout>;
  private timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private db: Database, private sessions: ReadonlyMap<number, Session>) {
    db.run(`CREATE TABLE IF NOT EXISTS async_jobs (
      id TEXT PRIMARY KEY, owner INTEGER NOT NULL, target INTEGER, duration INTEGER NOT NULL,
      created INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'waiting', finished INTEGER,
      route TEXT NOT NULL, notified INTEGER NOT NULL DEFAULT 0, initiating INTEGER NOT NULL DEFAULT 1
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS job_tests (
      id TEXT PRIMARY KEY, file TEXT NOT NULL, code INTEGER, output TEXT, expires INTEGER
    )`);
    this.prune();
    db.run("CREATE UNIQUE INDEX IF NOT EXISTS job_slot ON async_jobs(owner) WHERE state='waiting'");
    db.run("CREATE INDEX IF NOT EXISTS job_initiator ON async_jobs(owner) WHERE initiating=1");
    db.run("CREATE INDEX IF NOT EXISTS job_delivery ON async_jobs(notified) WHERE notified=0");
  }

  private prune() {
    clearTimeout(this.expiry);
    this.db.run('UPDATE job_tests SET output=NULL, expires=NULL WHERE expires<=?',[Date.now()]);
    const next = this.db.query<{at:number|null},[]>('SELECT min(expires) AS at FROM job_tests').get()?.at;
    if (next) {
      this.expiry = setTimeout(()=>this.prune(),Math.max(1,next-Date.now()));
      this.expiry.unref();
    }
  }

  request(session: Session, name: string, args: Record<string, unknown>, resolve: (id: number) => Session) {
    const read = name === 'job_read';
    const item = read ? session.jobItem : session.acceptedItem;
    if (!item || item.voice || item.callId || session.inPilot || session.info.node_id !== null) throw Error('Нет активного текстового хода');
    session.requireAccess();
    if (Buffer.byteLength(JSON.stringify(args)) > 65536) throw Error('request_too_large');
    if (Object.keys(args).some(key => key !== 'id' && (read || !['target','seconds','test'].includes(key)))) throw Error('policy_unverified');
    if (typeof args.id !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(args.id)) throw Error('Нужен UUID');
    const id = args.id.toLowerCase();
    const owner = session.id;
    if (args.target !== undefined && (typeof args.target !== 'number' || !Number.isSafeInteger(args.target) || args.target < 1))
      throw Error('Неверный target');
    const target = args.target === undefined ? null : args.target as number;
    const seconds = args.seconds;
    const file = args.test;
    let parent: string | undefined;
    if (file !== undefined) {
      validateTest(file);
      if (target !== null || !session.canRunTest) throw Error('policy_unverified');
    }
    const profile = () => this.db.query<{file:string; code:number|null; output:string|null; expires:number|null},[string]>(
      'SELECT * FROM job_tests WHERE id=?').get(id);
    const job = this.db.transaction(() => {
      const previous = this.get(id);
      if (previous && previous.owner !== owner) throw Error('Задача недоступна');
      if (read) {
        if (!previous) throw Error('Задача недоступна');
        return previous;
      }
      if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > 1800) throw Error('Нужно от 1 до 1800 секунд');
      const duration = seconds * 1000;
      if (previous) {
        if (previous.duration !== duration || previous.target !== target || profile()?.file !== file) throw Error('UUID уже использован для другого ожидания');
        return previous;
      }
      if (item.jobUntil && target === null && !file) throw Error('Таймер не может продлить себя');
      if (target !== null) {
        const child = resolve(target).info;
        if (child.parent_id !== owner || child.node_id !== null || child.orphaned_worker || child.status !== 'running')
          throw Error('Нужен активный локальный дочерний ход');
      }
      const active = this.db.query("SELECT owner FROM async_jobs WHERE state='waiting'").all() as {owner:number}[];
      for (const [key,run] of this.runs) {
        if (this.get(key)?.state !== 'waiting') active.push({owner:run.owner});
      }
      if (active.length >= 2 || active.some(row => row.owner === owner)) throw Error('capacity_exceeded');
      if (file) {
        parent = productionParent();
        this.db.run('INSERT INTO job_tests(id,file) VALUES(?,?)',[id,file]);
      }
      const route = JSON.stringify({route:item.route,assignmentStep:file ? session.requestSource : undefined});
      this.db.run('INSERT INTO async_jobs(id,owner,target,duration,created,route) VALUES(?,?,?,?,?,?)',
        [id,owner,target,duration,Date.now(),route]);
      return this.get(id)!;
    }).immediate();
    const test = profile();
    if (parent && test) void this.execute(job,session.info.folder,test.file,parent);
    if (!test && job.state === 'waiting' && !this.timers.has(id)) this.arm(job);
    const output = read && session.canRunTest && test?.output && test.expires && test.expires>Date.now() ? JSON.parse(test.output) : undefined;
    return {id, ...(test && {test:test.file,code:test.code,output}), target:job.target, state:job.state, deadline:job.created+job.duration, finished:job.finished};
  }

  private async execute(job:Job, folder:string, file:string, parent:string) {
    const controller = new AbortController();
    this.runs.set(job.id,{owner:job.owner,controller});
    try {
      const {result} = runTest(folder,file,job.duration/1000,parent,controller.signal);
      const {code,state,out,err} = await result;
      this.db.transaction(()=>{
        if (this.get(job.id)?.state !== 'waiting') return;
        this.db.run('UPDATE job_tests SET code=?,output=?,expires=? WHERE id=?',
          [code,JSON.stringify({stdout:out,stderr:err}),Date.now()+day,job.id]);
        this.finish(job,Date.now()>=job.created+job.duration && code!==0 ? 'timed_out' : state);
      })();
      this.prune();
    } catch (error) {
      console.error('Isolated test unavailable',error);
      this.finish(job,'rejected');
    } finally {
      this.runs.delete(job.id);
    }
  }

  private get(id: string) {
    return this.db.query<Job,[string]>('SELECT * FROM async_jobs WHERE id=?').get(id);
  }

  private arm(job: Job) {
    const timer = setTimeout(() => {
      this.timers.delete(job.id);
      try {
        this.finish(job, job.target === null ? 'elapsed' : 'timed_out');
      } catch (error) {
        console.error('Cannot persist wait deadline', error);
      }
    }, Math.max(0, job.created + job.duration - Date.now()));
    timer.unref();
    this.timers.set(job.id, timer);
  }

  // Called in the same transaction as the observed status transition.
  transition(session: number, status: string) {
    if (status === 'running') return;
    this.db.run('UPDATE async_jobs SET initiating=0 WHERE owner=? AND initiating=1',[session]);
    const job = this.db.query<Job,[number]>("SELECT * FROM async_jobs WHERE target=? AND state='waiting'").get(session);
    if (!job) return;
    // The usual report already wakes this parent.
    const report = this.db.query('SELECT 1 FROM pending_reports WHERE child_id=? AND parent_id=?').get(session,job.owner);
    this.finish(job, status, !!report);
  }

  private finish(job: Job, status: string, reported = false) {
    const changed = this.db.query(`UPDATE async_jobs SET state=?, finished=?, notified=?
      WHERE id=? AND state='waiting'`).run(status,Date.now(),Number(reported),job.id);
    if (changed.changes) this.afterCommit();
  }

  private afterCommit() {
    // Re-read committed rows even if the outer Session transaction rolled back.
    queueMicrotask(() => {
      try { this.flush(); }
      catch (error) { console.error('Cannot deliver wait event', error); }
    });
  }

  private flush(restoring = false) {
    for (const [id,run] of this.runs) {
      if (this.get(id)?.state !== 'waiting') run.controller.abort();
    }
    for (const [id,timer] of this.timers) {
      if (this.get(id)?.state === 'waiting') continue;
      clearTimeout(timer);
      this.timers.delete(id);
    }
    const ready = this.db.query<Job,[]>("SELECT * FROM async_jobs WHERE notified=0 AND state!='waiting' ORDER BY created").all();
    const wake = new Set<Session>();
    for (const job of ready) {
      const session = this.sessions.get(job.owner);
      const until = job.created + day;
      const commit = () => {
        if (!this.db.query('UPDATE async_jobs SET notified=1 WHERE id=? AND notified=0').run(job.id).changes)
          throw Error('Событие уже обработано');
      };
      if (!session || session.info.orphaned_worker || session.info.node_id !== null || Date.now() >= until) {
        commit();
        continue;
      }
      const test = this.db.query('SELECT 1 FROM job_tests WHERE id=?').get(job.id);
      const text = `[job ${job.id}] ${test ? 'bun test (HEAD), результат в job_read' : job.target === null ? 'Таймер' : 'Ожидание хода Session '+job.target}: ${job.state}. При необходимости проверь результат. Не повторяй запуск.`;
      session.queue.add(text, [], false, false, undefined, [], { ...JSON.parse(job.route), jobUntil:until, commit });
      if (!restoring) wake.add(session);
    }
    for (const session of wake) session.resumePending();
  }

  restore() {
    // The observed turn cannot survive the service. Never subscribe to its replacement.
    this.db.run("UPDATE async_jobs SET state='unknown',finished=?,notified=1 WHERE state='waiting' AND (target IS NOT NULL OR id IN (SELECT id FROM job_tests))",[Date.now()]);
    this.db.run('UPDATE async_jobs SET initiating=0 WHERE initiating=1');
    for (const job of this.db.query<Job,[]>("SELECT * FROM async_jobs WHERE state='waiting'").all()) {
      if (job.created + job.duration <= Date.now()) this.finish(job,'elapsed');
      else this.arm(job);
    }
    this.flush(true);
  }

  interrupted(owner: number) {
    return this.db.query('SELECT 1 FROM async_jobs WHERE owner=? AND initiating=1').get(owner);
  }

  cancel(owner: number) {
    const removed = this.db.query(`UPDATE async_jobs SET notified=1, initiating=0,
      finished=coalesce(finished,?), state=CASE WHEN state='waiting' THEN 'cancelled' ELSE state END
      WHERE owner=? AND (notified=0 OR initiating=1)`).run(Date.now(),owner);
    if (removed.changes) this.afterCommit();
  }

  forget(owner: number) {
    this.db.run('DELETE FROM job_tests WHERE id IN (SELECT id FROM async_jobs WHERE owner=?)',[owner]);
    const removed = this.db.query('DELETE FROM async_jobs WHERE owner=?').run(owner);
    if (removed.changes) this.afterCommit();
  }
}
