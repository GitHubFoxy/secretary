import type { Sessions } from './sessions';
import type { Database } from 'bun:sqlite';
import { isInternal, isSpecialist, SECRETARY_ID, type SessionRow } from './session';
import { chatMessage } from './chat';
import { fastEnabled } from './fast-setting';

type Entry = {day:string; answer:string; source:string};
type Publication = {entries:Entry[]; published:number; expires:number; cursor:number; token:string};
type Grant = {specialist:number; key:string; zone:string; questions:string; revision:number};
const normalize = (text:string) => text.trim().toLowerCase().replace(/\s+/gu,' ').replace(/\?$/,'').trim();
const followUp = 'откуда ты это знаешь';

function specialist(db:Database, id:number) {
  const row = db.query<SessionRow,[number]>('SELECT * FROM sessions WHERE id=?').get(id);
  if (row && isSpecialist(row) && !isInternal(row) && !row.hidden && !row.node_id && !row.group_lead)
    return row;
}

function tomorrow(zone:string, now:number) {
  const local = new Intl.DateTimeFormat('sv-SE',{timeZone:zone}).format(now);
  const date = new Date(local+'T00:00:00Z');
  date.setUTCDate(date.getUTCDate()+1);
  return date.toISOString().slice(0,10);
}

// Only the Host operator grants exact questions. A publisher cannot add routes.
export function grantKnowledge(db:Database,id:number,key:string,zone:string,questions:string[]) {

  const routes = questions.map(normalize);
  if (!routes.length || routes.some(q=>q.length>300 || !q.split(' ').includes('завтра')))
    throw Error('Укажите полные вопросы на завтра');
  return grant(db,id,key,zone,routes,null);
}

export function grantDataset(db:Database,id:number,key:string,zone:string,labels:string[]) {
  if (!Array.isArray(labels) || !labels.length || labels.length>8 ||
      !labels.every(l=>typeof l==='string' && l.length<=64 && /^[а-яё]{3,}(?: [а-яё]{2,}){0,4}$/iu.test(l.trim())))
    throw Error('Укажите от 1 до 8 коротких названий данных на русском языке');
  return grant(db,id,key,zone,[],JSON.stringify([...new Set(labels.map(normalize))]));
}

// Old readers only see an empty list of exact questions for a dataset.
function grant(db:Database,id:number,key:string,zone:string,questions:string[],labels:string|null) {
  if (!Number.isSafeInteger(id) || !specialist(db,id) || typeof key!=='string' || !/^[a-z][a-z0-9_-]{0,47}$/.test(key))
    throw Error('Проверьте специалиста и ключ');
  if (typeof zone!=='string' || !zone) throw Error('Укажите часовой пояс');
  try { tomorrow(zone,Date.now()); } catch { throw Error('Неизвестный часовой пояс'); }
  const granted = db.query<{revision:number},[number,string,string,string,string|null]>(`
    INSERT INTO knowledge_grants(specialist,key,zone,questions,labels) VALUES(?,?,?,?,?)
    ON CONFLICT(specialist,key) DO UPDATE SET zone=excluded.zone,questions=excluded.questions,labels=excluded.labels
    WHERE questions IS NULL RETURNING revision`).get(id,key,zone,JSON.stringify(questions),labels);
  if (!granted) throw Error('Сначала отзовите прежнее разрешение');
  return granted.revision;
}

export function revokeKnowledge(db:Database,id:number,key:string,revision?:number) {
  return db.query(`UPDATE knowledge_grants SET questions=NULL,publication=NULL,revision=revision+1
    WHERE specialist=? AND key=? AND questions IS NOT NULL AND revision=coalesce(?,revision)`)
    .run(id,key,revision ?? null).changes;
}

export function knowledgeAccess(sessions:Sessions,cmd:any) {
  const db = sessions.db;
  const specialists = sessions.list().filter(row=>specialist(db,row.id) && !sessions.get(row.id).callTask)
    .map(({id,name})=>({id,name:name || 'Специалист №'+id}));
  if (cmd.type==='knowledgeGrant') {
    if (!specialists.some(s=>s.id===cmd.id)) throw Error('Специалист недоступен');
    sessions.get(cmd.id).requireAccess();
    grantDataset(db,cmd.id,cmd.key,cmd.zone,cmd.labels);
  } else if (cmd.type==='knowledgeRevoke') {
    if (!Number.isSafeInteger(cmd.id) || typeof cmd.key!=='string' || !Number.isSafeInteger(cmd.revision) ||
        !revokeKnowledge(db,cmd.id,cmd.key,cmd.revision)) throw Error('Доступ изменился. Обновите список');
  }
  const grants = db.query<Grant & {labels:string|null;expires:number|null},[]>(`
    SELECT specialist,key,zone,questions,labels,revision,json_extract(publication,'$.expires') AS expires
    FROM knowledge_grants WHERE questions IS NOT NULL`).all().flatMap(g=>{
      const publisher = specialists.find(s=>s.id===g.specialist);
      return publisher ? [{...publisher,key:g.key,zone:g.zone,revision:g.revision,expires:g.expires,
        labels:g.labels && JSON.parse(g.labels),questions:g.labels ? null : JSON.parse(g.questions)}] : [];
    });
  return {specialists,grants};
}

function validDay(value:unknown) {
  return typeof value==='string' && /^\d{4}-\d\d-\d\d$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
}

function validEntry(value:unknown):value is Entry {
  const entry = value as Entry;
  return !!entry && Object.keys(entry).length===3 && validDay(entry.day) &&
    typeof entry.answer==='string' && !!entry.answer.trim() && entry.answer.length<=8000 &&
    typeof entry.source==='string' && !!entry.source.trim() && entry.source.length<=300 && !/[\r\n]/.test(entry.source);
}

export function publishKnowledge(db:Database,id:number,args:unknown) {
  const {key,expected,entries,validUntil} = (args ?? {}) as {key:string;expected:number;entries:Entry[];validUntil:string};
  const published = Date.now();
  const expires = typeof validUntil==='string' && validDay(validUntil.slice(0,10)) &&
    /^.{10}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(validUntil) ? Date.parse(validUntil) : NaN;
  if (Object.keys(args ?? {}).length!==4 || typeof key!=='string' || !Number.isSafeInteger(expected) || !Array.isArray(entries) || entries.length>31 ||
      !entries.every(validEntry) || new Set(entries.map(e=>e.day)).size!==entries.length ||
      !(expires>published && expires<=published+86400000)) throw Error('Проверьте даты, источник, срок и полноту ответа');
  return db.transaction(()=>{
    if (!specialist(db,id)) throw Error('Нет доступа к публикации');
    const cursor = db.query('SELECT coalesce(max(rowid),0) FROM events').values()[0][0];
    const publication = entries.length ? JSON.stringify({entries,published,expires,cursor,token:crypto.randomUUID()}) : null;
    const updated = db.query(`UPDATE knowledge_grants SET publication=?, revision=revision+1
      WHERE specialist=? AND key=? AND revision=? AND questions IS NOT NULL`).run(publication,id,key,expected);
    if (!updated.changes) throw Error('Нет разрешения или версия изменилась');
    return {revision:expected+1};
  })();
}

function route(db:Database,question:string) {
  const matches = db.query<Grant,[]>('SELECT specialist,key,zone,questions,revision FROM knowledge_grants WHERE questions IS NOT NULL').all()
    .filter(g=>JSON.parse(g.questions).includes(question));
  if (matches.length!==1) return;
  const grant = matches[0];
  const owner = specialist(db,grant.specialist);
  if (owner) return {grant,owner};
}

// A miss stays on the normal delivery path. Give Secretary a destination,
// never a stale answer or a second dispatch.
export function knowledgeHint(db:Database,input:string) {
  if (input.length>300 || !fastEnabled(db)) return;
  const match = route(db,normalize(input));
  if (match) return 'Уточни актуальный ответ у специалиста №'+match.owner.id+' через send. Не отправляй вопрос повторно.';
}

export function knowledgeReply(db:Database,input:string,now=Date.now()) {
  if (!fastEnabled(db) || input.length>300) return;
  let question = normalize(input);
  const explain = question===followUp;
  const unavailable = explain ? {
    text:'Источник прежнего ответа больше не подтверждён. Задайте исходный вопрос ещё раз.',
    knowledge:{unavailable:true},
  } : undefined;
  let previous: {question:string;day:string;token:string} | undefined;
  if (explain) {
    using rows = db.prepare<{json:string},[number]>('SELECT json FROM events WHERE session_id=? ORDER BY rowid DESC');
    for (const {json} of rows.iterate(SECRETARY_ID)) {
      const event = JSON.parse(json);
      if (event.type==='context_reset' || event.callId) return;
      const message = chatMessage(event);
      if (!message || message.kind==='skill') continue;
      if (event.type==='owner_reply') {
        if (event.knowledge?.unavailable) return unavailable;
        previous = event.knowledge;
      }
      break;
    }
    if (!previous?.token) return;
    question = previous.question;
  }
  // The ordinary harness cannot see local answers. Do not let it attribute
  // a previous local result to an unrelated turn when the source has changed.
  const match = route(db,question);
  if (!match || match.owner.status!=='idle') return unavailable;
  const {grant,owner} = match;
  const stored = db.query<{publication:string|null},[number,string]>(
    'SELECT publication FROM knowledge_grants WHERE specialist=? AND key=?').get(owner.id,grant.key);
  if (!stored?.publication) return unavailable;
  const record:Publication = JSON.parse(stored.publication);
  if (record.published>now || record.expires<=now || (previous && previous.token!==record.token)) return unavailable;
  // A new instruction may change the plan before a replacement has been published.
  if (db.query('SELECT 1 FROM pending_messages WHERE session_id=? LIMIT 1').get(owner.id) ||
      db.query(`SELECT 1 FROM events WHERE session_id=? AND rowid>? AND
        (json_extract(json,'$.type') IN ('context_reset','delivery_uncertain') OR
        (json_extract(json,'$.type')='user' AND json_extract(json,'$.queueId') IS NOT NULL)) LIMIT 1`).get(owner.id,record.cursor)) return unavailable;
  const day = tomorrow(grant.zone,now);
  const entry = record.entries.find(e=>e.day===day);
  if (!entry || (previous && previous.day!==day)) return unavailable;
  const source = (owner.name || 'Специалист №'+owner.id)+' · '+entry.source+' · версия '+grant.revision;
  const time = new Intl.DateTimeFormat('ru-RU',{timeZone:grant.zone,day:'numeric',month:'long',hour:'2-digit',minute:'2-digit'});
  const text = explain ? 'Источник ответа на '+day+' — '+source+'.\n\nОпубликовано '+time.format(record.published)+'.'
    : 'Завтра, '+day+'\n\n'+entry.answer+'\n\nИсточник — '+source;
  return {text,knowledge:{question,day,token:record.token}};
}
