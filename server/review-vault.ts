import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';

type Draft = { content:string; digest:string; version:number };
export type ReviewItem = {
  name:string; revision:number; active:number|null; content:string|null;
  versions:number[]; draft:Draft|null;
};
type Decision = {
  name:string; revision:number; decision:'approve'|'reject'|'revoke'|'restore';
  digest?:string; version?:number;
};
type State = {
  revision:number; next:number; active:Draft|null; draft:Draft|null; approved:Map<number,Draft>;
};
type Event = {
  name:string; revision:number; action:Decision['decision']|'propose';
  version:number|null; digest:string|null; content:string|null; restored:number|null; created:number;
};

const sha = (text:string) => createHash('sha256').update(text,'utf8').digest('hex');
const initial = (scope:string,epoch:number) => sha(JSON.stringify([scope,epoch]));
const chain = (previous:string, e:Event) => sha(JSON.stringify([
  previous,e.name,e.revision,e.action,e.version,e.digest,e.content,e.restored,e.created,
]));

function check(ok:unknown): asserts ok {
  if (!ok) throw Error('Недоступная версия или повреждённый журнал навыков');
}

function key(value:string) {
  check(typeof value==='string' && value.trim() && !value.startsWith('\uFEFF') && !value.includes('\0') && Buffer.from(value).toString()===value);
}

function empty():State {
  return {revision:0,next:1,active:null,draft:null,approved:new Map()};
}

// The same transition rules validate stored history and incoming changes.
function apply(state:State, e:Event) {
  check(e.revision===state.revision+1);
  switch (e.action) {
    case 'propose':
    case 'restore': {
      check(!state.draft && e.version===state.next);
      if (e.action==='restore') {
        check(e.restored!==null && e.content===null);
        const source = state.approved.get(e.restored);
        check(source && source.digest===e.digest);
        state.draft = {...source,version:e.version};
      } else {
        check(e.restored===null && typeof e.content==='string' && sha(e.content)===e.digest);
        state.draft = {version:e.version,digest:e.digest,content:e.content};
      }
      state.next++;
      break;
    }
    case 'approve':
    case 'reject': {
      const draft = state.draft;
      check(draft && draft.version===e.version && draft.digest===e.digest);
      if (e.action==='approve') {
        state.approved.set(draft.version,draft);
        state.active = draft;
      }
      state.draft = null;
      break;
    }
    case 'revoke':
      check(state.active || state.draft);
      state.active = state.draft = null;
      break;
    default: throw Error('Неизвестное решение');
  }
  state.revision = e.revision;
}

export class ReviewVault {
  constructor(private db:Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS review_vault_scopes(
        scope TEXT PRIMARY KEY NOT NULL, epoch INTEGER NOT NULL, head TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS review_vault_log(
        id INTEGER PRIMARY KEY, scope TEXT NOT NULL, epoch INTEGER NOT NULL,
        name TEXT NOT NULL, revision INTEGER NOT NULL, action TEXT NOT NULL,
        version INTEGER, digest TEXT, content TEXT, restored INTEGER, created INTEGER NOT NULL,
        UNIQUE(scope,epoch,name,revision)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS review_vault_history ON review_vault_log(scope,epoch,id);
    `);
  }

  private access<T>(scope:string,epoch:number,mode:'deferred'|'immediate',run:(items:Map<string,State>,head:string)=>T):T {
    key(scope);
    check(Number.isSafeInteger(epoch) && epoch>=0);
    // Persist a higher trusted epoch even if the command that first observes it fails CAS.
    const current = this.db.query<{epoch:number;head:string},[string]>(
      'SELECT epoch,head FROM review_vault_scopes WHERE scope=?');
    const seen = current.get(scope);
    if (!seen) check(!this.db.query('SELECT 1 FROM review_vault_log WHERE scope=? LIMIT 1').get(scope));
    if (!seen || seen.epoch<epoch) {
      this.db.run(`INSERT INTO review_vault_scopes VALUES(?,?,?)
        ON CONFLICT(scope) DO UPDATE SET epoch=excluded.epoch,head=excluded.head
        WHERE excluded.epoch>review_vault_scopes.epoch`,[scope,epoch,initial(scope,epoch)]);
    }
    return this.db.transaction(()=>{
      const row = current.get(scope);
      if (!row || row.epoch!==epoch) throw Error('Устаревшее поколение доступа к навыкам');
      const items = new Map<string,State>();
      let head = initial(scope,epoch);
      const events = this.db.query<Event,[string,number]>(`SELECT name,revision,action,version,digest,content,restored,created
        FROM review_vault_log WHERE scope=? AND epoch=? ORDER BY id`);
      for (const event of events.iterate(scope,epoch)) {
        const state = items.get(event.name) ?? empty();
        apply(state,event);
        items.set(event.name,state);
        head = chain(head,event);
      }
      check(head===row.head);
      return run(items,head);
    })[mode]();
  }

  list(scope:string,epoch:number):ReviewItem[] {
    return this.access(scope,epoch,'deferred',items=>Array.from(items,([name,state])=>({
      name, revision:state.revision, active:state.active?.version ?? null, content:state.active?.content ?? null,
      versions:[...state.approved.keys()], draft:state.draft,
    })));
  }

  approved(scope:string,epoch:number):{name:string;content:string;version:number}[] {
    return this.access(scope,epoch,'deferred',items=>Array.from(items).flatMap(([name,{active}])=>
      active ? [{name,content:active.content,version:active.version}] : []));
  }

  propose(scope:string,epoch:number,name:string,content:string,expected:number):void {
    check(typeof content==='string' && Buffer.from(content).toString()===content);
    this.write(scope,epoch,name,expected,state=>({
      action:'propose',version:state.next,content,digest:sha(content),restored:null,
    }));
  }

  decide(scope:string,epoch:number,cmd:Decision):void {
    const {name,revision,decision,version,digest} = cmd;
    this.write(scope,epoch,name,revision,state=>{
      if (decision==='restore') {
        check(version!==undefined);
        const source = state.approved.get(version);
        check(source && (digest===undefined || digest===source.digest));
        return {action:decision,version:state.next,content:null,digest:source.digest,restored:version};
      }
      if (decision==='revoke') {
        return {action:decision,version:null,digest:null,content:null,restored:null};
      }
      check(decision==='approve' || decision==='reject');
      return {action:decision,version:version ?? null,digest:digest ?? null,content:null,restored:null};
    });
  }

  private write(scope:string,epoch:number,name:string,expected:number,
    change:(state:State)=>Omit<Event,'name'|'revision'|'created'>) {
    key(name);
    this.access(scope,epoch,'immediate',(items,head)=>{
      const state = items.get(name) ?? empty();
      if (state.revision!==expected) throw Error('Обновите список навыков');
      const e = {...change(state),name,revision:expected+1,created:Date.now()};
      apply(state,e);
      // Bun's UTF-16 SQLite text binding strips a leading BOM. Bind the exact UTF-8 bytes.
      const bytes = e.content===null ? null : Buffer.from(e.content);
      this.db.run(`INSERT INTO review_vault_log(scope,epoch,name,revision,action,version,digest,content,restored,created)
        VALUES(?,?,?,?,?,?,?,CAST(? AS TEXT),?,?)`,[scope,epoch,name,e.revision,e.action,e.version,e.digest,bytes,e.restored,e.created]);
      this.db.run('UPDATE review_vault_scopes SET head=? WHERE scope=? AND epoch=?',[chain(head,e),scope,epoch]);
    });
  }
}
