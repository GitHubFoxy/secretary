import { ProcessSuggestions } from './process-suggestions';
import {sameFact} from './preference';
import { OwnerMemory } from './owner-memory';
import {ReviewVault} from './review-vault';
import {reviewLearning} from './review-learning';
import {artifactLearning} from './artifact-learning';
import { writeEvent } from './database';
import { dismissPreference, preferences } from './commitments';
import type { Database } from 'bun:sqlite';
import { Evolution, type Kind } from './evolution';
import { AutoSkills } from './auto-skills';
import { Facts } from './facts';
import type { Memory } from './memory';
import { TextVault } from './text-vault';
import { named, prepareText, type Example } from './text-learning';
import { isInternal, isSpecialist, SECRETARY_ID, type SessionRow } from './session-id';
import type { Sessions } from './sessions';

// A Host database belongs to one Owner. Paths and human-readable names are never capabilities.
type Binding = { scope: string; after_event: number };
type Target = { id: number; scope: string };
type Edit = Target & {epoch?:number;  key: string; value: string; version: number; file?: string; fileVersion?: string };

export class FactAccess {
  private processes = new ProcessSuggestions(name=>!!this.db.query(
    'SELECT 1 FROM suggested_processes WHERE name=?').get(name),
    name=>this.db.run('INSERT OR IGNORE INTO suggested_processes(name) VALUES (?)',[name]));

  observeProcess(peer:object,id:string,text:string,answer:string) {
    this.processes.observe(peer,this.afterEvent(SECRETARY_ID),id,text,answer,this.sessions.approvals.skills);
  }

  dismissSuggestion(value:string) {
    dismissPreference(this.db,value);
  }

  readonly ownerMemory = new OwnerMemory(this);
  ownerFacts() {
    const {scope}=this.binding(this.sessions.get(SECRETARY_ID).info);
    return {scope,epoch:this.epoch(scope),facts:this.facts.list(scope)};
  }
  private facts: Facts;
  readonly evolution: Evolution;
  readonly skills: AutoSkills;

  private vault?:TextVault;
  private reviews?:ReviewVault;

  constructor(private db: Database, private sessions: Sessions, textRoot?:string) {
    if (textRoot) {
      try { this.vault = new TextVault(db,textRoot); this.reviews=new ReviewVault(db); }
      catch { console.error('Хранилище процедур недоступно. Текстовое обучение отключено.'); }
    }
    this.evolution = new Evolution(db,()=>this.sessions.approvals.skills.list());
    this.skills = new AutoSkills(db, SECRETARY_ID);
    this.facts = new Facts(db);
    // Store only the fixed procedure name or a history boundary, never the proposed personal value.
    db.run('CREATE TABLE IF NOT EXISTS suggested_processes(name TEXT PRIMARY KEY)');
    db.run('CREATE TABLE IF NOT EXISTS dismissed_preferences(cursor INTEGER PRIMARY KEY)');
    db.run(`CREATE TABLE IF NOT EXISTS fact_bindings (
      session_id INTEGER PRIMARY KEY, scope TEXT NOT NULL, after_event INTEGER NOT NULL DEFAULT 0
    )`);
    db.run('CREATE TABLE IF NOT EXISTS fact_epochs (scope TEXT PRIMARY KEY, epoch INTEGER NOT NULL)');
    db.run('CREATE INDEX IF NOT EXISTS fact_scope ON fact_bindings(scope)');
  }

  private textTarget(id:number) {
    const session = this.sessions.getLocal(id);
    session.requireAccess();
    const row = session.info;
    if (!this.vault || !this.eligible(row) || row.hidden || (id!==SECRETARY_ID && isInternal(row)) ||
        !this.sessions.harnesses.includes(row.harness) || row.harness==='agy') throw Error('Процедуры недоступны');
    const {scope} = this.binding(row);
    return {vault:this.vault,scope,epoch:this.epoch(scope)};
  }

  reviewSkills(id:number) {
    const {scope,epoch}=this.textTarget(id);
    return {scope,epoch,items:this.reviews!.list(scope,epoch)};
  }

  reviewDecision(cmd:Target & {epoch:number} & Parameters<ReviewVault['decide']>[2]) {
    const {scope,epoch}=this.textTarget(cmd.id);
    if(scope!==cmd.scope || epoch!==cmd.epoch) throw Error('Обновите список навыков');
    if((cmd.decision==='approve'||cmd.decision==='restore') &&
        this.vault!.list(scope,epoch).some(x=>x.name===cmd.name))throw Error('Это имя занято правилом оформления');
    // Reviewed turns are never resumed or included in transcripts. Keep the ordinary
    // thread and its request history intact, including on rejection and revocation.
    this.change(scope,()=>{
      this.reviews!.decide(scope,epoch,cmd);
      return false;
    });
    return this.reviewSkills(cmd.id);
  }

  textSkills(id:number) {
    const {vault,scope,epoch} = this.textTarget(id);
    return {scope,epoch,items:vault.list(scope,epoch)};
  }

  rollbackText(cmd:Target & {epoch:number;name:string;version:number;expected:number}) {
    const {vault,scope,epoch} = this.textTarget(cmd.id);
    if (scope!==cmd.scope || epoch!==cmd.epoch) throw Error('Обновите список процедур');
    this.change(scope,()=>{
      vault.rollback(scope,epoch,cmd.name,cmd.version,cmd.expected);
      return true;
    });
    return this.textSkills(cmd.id);
  }

  prepare(row:SessionRow,input:string,previous?:Example,plain=true,control?:string) {
    if (!this.vault || !this.eligible(row) || row.harness==='agy' || row.hidden ||
        (row.id!==SECRETARY_ID && isInternal(row))) return;
    const {vault,scope,epoch} = this.textTarget(row.id);
    const model=row.model, harness=row.harness, boundary=this.afterEvent(row.id);
    const format=named(input);
    if(format && this.reviews?.list(scope,epoch).some(x=>x.name===format.name) && (format.text||!plain)) return;
    const review=plain && this.reviews && reviewLearning(this.reviews,{scope,epoch,model,harness,boundary},input,previous,control);
    const occupied=()=>review && vault.list(scope,epoch).some(x=>x.name===review.name);
    const plan = (row.id!==SECRETARY_ID && artifactLearning(vault,scope,epoch,input,row.folder)) ||
      (review && !occupied() ? review :
      prepareText(vault,scope,epoch,input,row.id===SECRETARY_ID,previous?.solution?undefined:previous));
    if (!plan) return;
    const valid = () => {
      const current=this.textTarget(row.id);
      const info=this.sessions.get(row.id).info;
      if(current.scope!==scope || current.epoch!==epoch)return false;
      if(plan===review && occupied())return false;
      if(format?.text && this.reviews?.list(scope,epoch).some(x=>x.name===format.name))return false;
      return info.model===model &&
        info.harness===harness && boundary===this.afterEvent(row.id);
    };
    return {...plan,valid};
  }

  private epoch(scope:string) {
    return this.db.query<{epoch:number},[string]>('SELECT epoch FROM fact_epochs WHERE scope=?').get(scope)?.epoch ?? 0;
  }

  private eligible(row: SessionRow) {
    // Remote execution requires an explicit machine identity policy before enabling memory.
    return row.node_id === null &&
      (row.id === SECRETARY_ID || isSpecialist(row));
  }

  private binding(row: SessionRow): Binding {
    if (!this.eligible(row)) throw new Error('Память недоступна для этой сессии');
    const saved = this.db.query('SELECT scope, after_event FROM fact_bindings WHERE session_id=?').get(row.id) as Binding | null;
    if (saved) return saved;
    const scope = crypto.randomUUID();
    this.db.run('INSERT INTO fact_bindings(session_id,scope) VALUES (?,?)', [row.id, scope]);
    return {scope, after_event:0};
  }

  private members(scope: string) {
    const rows = this.db.query('SELECT session_id FROM fact_bindings WHERE scope=?').all(scope) as {session_id:number}[];
    return rows.map(row => this.sessions.get(row.session_id));
  }

  private canJoin(row: SessionRow, scope: string) {
    return isSpecialist(row) && this.members(scope).length === 1 && !row.harness_session_id &&
      !this.sessions.get(row.id).queue.length && !this.db.query('SELECT 1 FROM events WHERE session_id=? LIMIT 1').get(row.id) &&
      !this.facts.list(scope).length;
  }

  // Only the authenticated Owner UI calls these management methods.
  view(id: number) {
    const row = this.sessions.get(id).info;
    const {scope} = this.binding(row);
    const projects = this.sessions.list().filter(s => this.eligible(s) && isSpecialist(s)).map(s =>
      ({id:s.id, name:s.name || 'Сессия #' + s.id, folder:s.folder, scope:this.binding(s).scope}));
    const facts = this.facts.list(scope);
    const suggestions = id === SECRETARY_ID ? preferences(this.db).filter(s=>!facts.some(f=>sameFact(f.value,s.value))) : undefined;
    return {scope, epoch:this.epoch(scope), projects, suggestions, evolution:id === SECRETARY_ID ? {...this.evolution.view(),ownerOnly:this.sessions.get(id).ownerProcedures,available:this.sessions.get(id).procedureAvailable} : undefined, auto: id === SECRETARY_ID ? this.skills.view() : undefined, facts, canJoin:this.canJoin(row, scope)};
  }

  procedure(cmd:Target & {action:string; kind:Kind; version:number; revision:number}) {
    if (this.checked(cmd).id !== SECRETARY_ID) throw Error('Только основной чат');
    const session = this.sessions.get(cmd.id);
    if (cmd.action==='enable'&&!session.procedureAvailable) throw Error('Нет изолированного адаптера');
    if ((session.busy || session.queue.length) && !(session.inProcedure && ['disable','archive','restore','lock'].includes(cmd.action)))
      throw Error('Дождитесь завершения работы');
    if(cmd.action==='consolidate')return session.consolidate(cmd.kind,cmd.revision);
    this.evolution.decide(cmd.action,cmd.kind,cmd.version,cmd.revision);
  }

  decide(cmd: Target & {action:string; version:number; revision:number}) {
    if (this.checked(cmd).id !== SECRETARY_ID) throw new Error('Только для основного чата');
    this.change(cmd.scope, () => this.skills.decide(cmd.action, cmd.version, cmd.revision));
  }

  private checked({id, scope}: Target) {
    const row = this.sessions.get(id).info;
    if (id !== row.id || this.binding(row).scope !== scope) throw new Error('Область памяти изменилась. Обновите список.');
    return row;
  }

  join(cmd: Target & {from:number; fromScope:string}) {
    const row = this.checked(cmd);
    const source = this.checked({id:cmd.from, scope:cmd.fromScope});
    if (row.id === source.id || !isSpecialist(source) || source.folder !== row.folder || !this.canJoin(row, cmd.scope))
      throw new Error('Связать можно только новый пустой тред с проектом в этой папке');
    this.db.run('UPDATE fact_bindings SET scope=? WHERE session_id=?', [cmd.fromScope, row.id]);
    this.sessions.renewToken(row.id);
  }

  save(cmd: Edit, markdown: Memory, ownerSource?:string) {
    const row = this.checked(cmd);
    let source = ownerSource ?? ('Владелец · #' + row.id);
    if (cmd.file !== undefined) {
      const file = markdown.read(cmd.file);
      if (cmd.version !== 0 || !file.text || file.version !== cmd.fileVersion ||
          typeof cmd.value !== 'string' || !file.text.includes(cmd.value.trim()))
        throw new Error('Проверьте выделенный фрагмент и версию файла');
      source = 'Markdown · ' + cmd.file;
    }
    this.change(cmd.scope, () => {
      // An offline create has version zero both before and after a deletion.
      if ((cmd.epoch === undefined ? 0 : cmd.epoch) !== this.epoch(cmd.scope))
        throw Error('Память изменилась. Закройте черновик и обновите список.');
      const saved = this.facts.save(cmd.scope, {key:cmd.key, value:cmd.value, version:cmd.version, source});
      return cmd.version !== 0 && saved.version !== cmd.version;
    }, cmd.version);
  }

  forget(cmd: Target & {key:string; version:number}) {
    this.checked(cmd);
    this.change(cmd.scope, () => {
      this.facts.forget(cmd.scope, cmd.key, cmd.version);
      return true;
    }, cmd.version);
  }

  private change(scope: string, write: () => boolean, version?: number) {
    const members = this.members(scope);
    if (members.some(s => s.busy || s.info.status === 'running' || s.queue.length))
      throw new Error('Дождитесь завершения работы и очереди связанных тредов');
    // Old answers may paraphrase the value. Keep them in the Owner UI, but never replay
    // earlier events into the model after a correction or deletion.
    const reset = this.db.transaction(() => {
      const previous = version ? this.db.query<{value:string}, [string,number]>(
        'SELECT value FROM facts WHERE scope=? AND version=?').get(scope,version) : null;
      if (!write()) return false;
      if (version) this.db.run(`INSERT INTO fact_epochs VALUES (?,1)
        ON CONFLICT(scope) DO UPDATE SET epoch=epoch+1`, [scope]);
      if (members.some(s=>s.id===SECRETARY_ID)) this.evolution.invalidate(previous?.value);
      for (const {id} of members) {
        writeEvent(this.db, id, {type:'context_reset'});
        if (id===SECRETARY_ID) this.db.run('DELETE FROM dismissed_preferences');
        this.db.run('DELETE FROM request_steps WHERE session=?',[id]);
        this.db.run('UPDATE sessions SET harness_session_id=NULL WHERE id=?', [id]);
        this.db.run(`UPDATE fact_bindings SET after_event=COALESCE(
          (SELECT MAX(rowid) FROM events WHERE session_id=?),0) WHERE session_id=?`, [id,id]);
      }
      return true;
    })();
    if (reset) for (const member of members) {
      if (member.id === SECRETARY_ID) this.skills.clearPrevious();
      member.clearResume();
      this.sessions.renewToken(member.id);
    }
  }

  beforeDelete(row: SessionRow) {
    if (!this.eligible(row)) return;
    const {scope} = this.binding(row);
    if (this.members(scope).length === 1 && this.facts.list(scope).length)
      throw new Error('Сначала удалите факты проекта или свяжите с ним другой тред');
  }

  afterEvent(id: number) {
    return (this.db.query('SELECT after_event FROM fact_bindings WHERE session_id=?').get(id) as Binding | null)?.after_event ?? 0;
  }

  search(id: number, query: string) {
    const {scope} = this.binding(this.sessions.get(id).info);
    return this.facts.search(scope, query, 5);
  }

  context(row: SessionRow, query: string) {
    if (!this.eligible(row) || !query.trim() || query.trimStart().startsWith('/')) return '';
    const results = this.facts.search(this.binding(row).scope, query, 5);
    let block = '';
    for (const {key, value} of results) {
      const line = JSON.stringify([key, value]).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
      const next = block + line + '\n';
      if (Buffer.byteLength(next) <= 460) block = next;
    }
    return block ? '<memory-data>\n' + block + '</memory-data>\n\n' : '';
  }
}
