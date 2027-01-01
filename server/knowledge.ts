import type { Sessions } from './sessions';
import type { Database } from 'bun:sqlite';
import { isInternal, isSpecialist, SECRETARY_ID, type SessionRow } from './session-id';
import { explicitSource, localDay, queryDay, shift, sourceQuestion } from './knowledge-query';
import { chatMessage } from './chat';
import { fastEnabled } from './fast-setting';

type Entry = {day:string; answer:string; source:string};
type Publication = {entries:Entry[]; published:number; expires:number; cursor:number; token:string};
type Grant = {labels:string|null;specialist:number; key:string; zone:string; questions:string; revision:number};
const normalize = (text:string) => text.trim().toLowerCase().replace(/\s+/gu,' ').replace(/\?$/,'').trim();


function specialist(db:Database, id:number) {
  const row = db.query<SessionRow,[number]>('SELECT * FROM sessions WHERE id=?').get(id);
  const root = db.query<{folder:string},[number]>('SELECT folder FROM sessions WHERE id=?').get(SECRETARY_ID);
  if (row && !row.folder.startsWith(root?.folder+'/call-') && isSpecialist(row) && !isInternal(row) && !row.hidden && !row.node_id && !row.group_lead)
    return row;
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
  try { localDay(zone,Date.now()); } catch { throw Error('Неизвестный часовой пояс'); }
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
  const epoch = () => db.query('SELECT version FROM knowledge_epoch').values()[0][0];
  const specialists = sessions.list().filter(row=>specialist(db,row.id) && !sessions.get(row.id).callTask)
    .map(({id,name})=>({id,name:name || 'Специалист №'+id}));
  if (cmd.type==='knowledgeGrant') {
    if (cmd.epoch!==epoch()) throw Error('Разрешения изменились. Обновите список');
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
  return {specialists,grants,epoch:epoch()};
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

type Context = {
  token:string; day:string; today:string; key:string; specialist:number; client?:string;
  at:number; dataset:boolean; question:string;
};

function previousAnswer(db:Database,client:string|undefined,now:number,callId?:string,explicit=false) {
  using rows = db.prepare<{json:string},[number]>('SELECT json FROM events WHERE session_id=? ORDER BY rowid DESC LIMIT 32');
  for (const {json} of rows.iterate(SECRETARY_ID)) {
    const event = JSON.parse(json);
    if (event.type==='context_reset' || (event.callId && event.callId!==callId)) return;
    const message = chatMessage(event);
    if (!message || message.kind==='skill') continue;
    const prior:Context|undefined = event.type==='owner_reply' ? event.knowledge : undefined;
    if (explicit && !prior) continue;
    if (prior?.token && event.callId===callId && prior.client===client && now>=prior.at && now-prior.at<600000) return prior;
    return;
  }
}

function routes(db:Database,question:string,now:number,prior?:Context) {
  const grants = db.query<Grant,[]>(`SELECT specialist,key,zone,questions,labels,revision
    FROM knowledge_grants WHERE questions IS NOT NULL`).all();
  return grants.flatMap(grant=>{
    const today = localDay(grant.zone,now);
    const same = prior && prior.specialist===grant.specialist && prior.key===grant.key && prior.today===today;
    if (!grant.labels) {
      if (!JSON.parse(grant.questions).includes(question)) return [];
      return [{grant,today,day:shift(today,1),topic:true,relative:false}];
    }
    const match = queryDay(question,JSON.parse(grant.labels),today,!!same,prior?.dataset && prior.today===today ? prior.day : undefined);
    return match ? [{grant,today,...match}] : [];
  });
}

export function knowledgeHint(db:Database,input:string) {
  if (input.length>300 || !fastEnabled(db)) return;
  if (sourceQuestion(input) || queryDay(input,[],localDay('UTC',Date.now()),true))
    return 'Если уточнение относится к локальному ответу, его содержимое и источник недоступны. Попроси повторить полный вопрос, не угадывай.';
  const matches = routes(db,normalize(input),Date.now());
  if (matches.length!==1) return;
  const owner = specialist(db,matches[0].grant.specialist);
  if (owner) return 'Уточни актуальный ответ у специалиста №'+owner.id+' через send. Не отправляй вопрос повторно.';
}

export function knowledgeReply(db:Database,input:string,now=Date.now(),client?:string,callId?:string,changedRoute=false) {
  if (!fastEnabled(db) || input.length>300) return;
  const explicit = explicitSource(input);
  const prior = changedRoute && !explicit ? undefined : previousAnswer(db,client,now,callId,explicit);
  const explain = sourceQuestion(input);
  if (explain && !prior) return;
  const question = explain ? prior!.question : normalize(input);
  const matches = routes(db,question,now,prior);
  // Keep the original warning for legacy exact grants.
  const unavailable = explain && prior && !prior.dataset ? {
    text:'Источник прежнего ответа больше не подтверждён. Задайте исходный вопрос ещё раз.',
    knowledge:prior,
  } : undefined;
  if (matches.length!==1) return unavailable;
  const {grant,today,topic} = matches[0];
  const day = explain ? prior!.day : matches[0].day;
  const owner = specialist(db,grant.specialist);
  if (!owner || owner.status!=='idle') return unavailable;
  const previous = explain || !topic ? prior : undefined;
  if (!topic && previous && routes(db,previous.question,now).length!==1) return;
  if (previous && (previous.today!==today || previous.key!==grant.key || previous.specialist!==owner.id))
    return unavailable;
  if (matches[0].relative) {
    if (!prior || !prior.dataset) return;
    const origin=routes(db,prior.question,now);
    if (origin.length!==1 || origin[0].grant.specialist!==prior.specialist || origin[0].grant.key!==prior.key ||
        origin[0].grant.zone!==grant.zone || !currentEntry(db,origin[0].grant,prior.day,now,prior.token)) return;
  }
  const current=currentEntry(db,grant,day,now,previous?.token);
  if (!current) return unavailable;
  const {record,entry}=current;
  const source = (owner.name || 'Специалист №'+owner.id)+' · '+entry.source+' · версия '+grant.revision;
  const time = new Intl.DateTimeFormat('ru-RU',{timeZone:grant.zone,day:'numeric',month:'long',hour:'2-digit',minute:'2-digit'});
  const text = explain ? 'Источник ответа на '+day+' — '+source+'.\n\nОпубликовано '+time.format(record.published)+'.'
    : day+'\n\n'+entry.answer+'\n\nИсточник — '+source;
  // Resolve deictic dates once. Repeating the source question must not reinterpret them.
  const bound = matches[0].relative ? question.replace(/(?:этот|тот) (?:же )?день/u,day) : question;
  return {text,knowledge:{question:topic ? bound : prior!.question,day,today,token:record.token,
    specialist:owner.id,key:grant.key,dataset:!!grant.labels,client,at:now}};
}

function currentEntry(db:Database,grant:Grant,day:string,now:number,token?:string) {
  if (specialist(db,grant.specialist)?.status!=='idle') return;
  const stored = db.query<{publication:string|null},[number,string]>(
    'SELECT publication FROM knowledge_grants WHERE specialist=? AND key=?').get(grant.specialist,grant.key);
  if (!stored?.publication) return;
  const record:Publication = JSON.parse(stored.publication);
  if (record.published>now || record.expires<=now || (token && token!==record.token)) return;
  // A new instruction may change the plan before a replacement has been published.
  if (db.query('SELECT 1 FROM pending_messages WHERE session_id=? LIMIT 1').get(grant.specialist) ||
      db.query(`SELECT 1 FROM events WHERE session_id=? AND rowid>? AND
        (json_extract(json,'$.type') IN ('context_reset','delivery_uncertain') OR
        (json_extract(json,'$.type')='user' AND json_extract(json,'$.queueId') IS NOT NULL)) LIMIT 1`).get(grant.specialist,record.cursor)) return;
  const entry = record.entries.find(e=>e.day===day);
  if (!entry) return;
  return {record,entry};
}
