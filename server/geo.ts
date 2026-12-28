import { createHash } from 'node:crypto';
import { SECRETARY_ID } from './session-id';
import type { Database } from 'bun:sqlite';

// A Host database belongs to one Owner. Location and radio data stay on the phone.
export function initGeo(db: Database) {
  db.run('CREATE TABLE IF NOT EXISTS geo_requests(source TEXT PRIMARY KEY, answer TEXT NOT NULL)');
  if (!db.query("SELECT 1 FROM pragma_table_info('geo_requests') WHERE name='digest'").get()) {
    db.transaction(()=>{
      db.run('ALTER TABLE geo_requests ADD COLUMN digest TEXT');
      db.run('ALTER TABLE geo_requests ADD COLUMN awaitingText INTEGER NOT NULL DEFAULT 0');
    })();
  }
  const deviceSchema = 'CREATE TABLE IF NOT EXISTS geo_devices(deviceId TEXT PRIMARY KEY, identity TEXT UNIQUE, name TEXT NOT NULL, placeVersion INTEGER DEFAULT 0)';
  if (db.query(`SELECT 1 FROM pragma_table_info('geo_devices') WHERE name='identity' AND "notnull"=1`).get()) {
    // The first pilot required a credential even for retired installations.
    db.transaction(()=>{
      db.run('ALTER TABLE geo_devices RENAME TO geo_devices_old');
      db.run(deviceSchema);
      db.run('INSERT INTO geo_devices SELECT deviceId,identity,name,placeVersion FROM geo_devices_old');
      db.run('DROP TABLE geo_devices_old');
    })();
  } else db.run(deviceSchema);
  db.run('CREATE TABLE IF NOT EXISTS geo_commands(id TEXT, rev INTEGER, deviceId TEXT, operation TEXT, ack INTEGER, PRIMARY KEY(id,rev))');
  db.run('CREATE TABLE IF NOT EXISTS geo_receipts(eventId TEXT PRIMARY KEY, payload TEXT NOT NULL)');
  db.run(`CREATE TABLE IF NOT EXISTS geo_rules (
    id TEXT PRIMARY KEY, source TEXT UNIQUE NOT NULL, lastTurn TEXT, text TEXT NOT NULL,
    rev INTEGER NOT NULL DEFAULT 1, deviceId TEXT, placeId TEXT NOT NULL DEFAULT 'home',
    placeVersion INTEGER NOT NULL DEFAULT 0, desired TEXT NOT NULL DEFAULT 'draft',
    observed TEXT NOT NULL DEFAULT 'pending', reason TEXT, lastAckAt INTEGER, seq INTEGER DEFAULT 0
  )`);
}

// Direct chat records the user event after this call. MCP has already recorded it.
function previousTurn(db:Database,source:string) {
  const previous = db.query("SELECT json_extract(json,'$.clientMessageId') AS turn FROM events " +
    "WHERE session_id=? AND json_extract(json,'$.type')='user' AND json_extract(json,'$.clientMessageId') IS NOT ? " +
    "ORDER BY rowid DESC LIMIT 1").get(SECRETARY_ID,source) as {turn:string|null}|null;
  return previous?.turn;
}

function lastOwnerInput(db:Database) {
    return db.query(`SELECT json_extract(json,'$.clientMessageId') AS turn FROM events
      WHERE session_id=? AND json_extract(json,'$.type')='user' ORDER BY rowid DESC LIMIT 1`)
      .get(SECRETARY_ID) as {turn:string|null}|null;
}

export function awaitingGeoReply(db:Database) {
  return !!awaitingText(db,lastOwnerInput(db)?.turn);
}

function awaitingText(db:Database,source?:string|null) {
  return source && db.query('SELECT 1 FROM geo_requests WHERE source=? AND awaitingText=1').get(source);
}

const arrival = /^(?:(?:каждый|в следующий) раз,? )?когда (?:я )?(?:в следующий раз (?:я )?)?(?:(?:приду|вернусь|приеду)(?: снова)? домой|домой (?:приду|вернусь|приеду))(?: в следующий раз)?(?=$|[, :—-])/iu;
const remind = /^напомни(?: мне)?(?:,? пожалуйста)?(?=$|[, :—-])[, :—-]*/iu;
const reminderText = /^(?:про|о|об|что|не|[\p{L}-]+(?:ть|ться|ти|чь))(?: |$)/iu;
const conditions = /(?:кажд(?:ый раз|ую|ое)|ежедневно|после |в \d|по будням|если |завтра|сегодня|через \d)/iu;

function returnTask(phrase:string):string|undefined {
  const first = arrival.exec(phrase);
  if (first) {
    const rest = phrase.slice(first[0].length).replace(/^[, :—-]+/u,'');
    if (remind.test(rest)) return rest.replace(remind,'');
  }
  if (!remind.test(phrase)) return;
  const rest = phrase.replace(remind,'');
  const when = rest.search(/(?:^|(?<=[ ,]))(?:в следующий раз,? )?когда /iu);
  if (when<0) return;
  const clause = rest.slice(when);
  const event = arrival.exec(clause);
  if (!event) return;
  const before = rest.slice(0,when).replace(/[, :—-]+$/u,'');
  const after = clause.slice(event[0].length).replace(/^[, :—-]+/u,'');
  if (before && (after || !reminderText.test(before))) return;
  return before || after;
}

function replyText(input:string,phrase:string) {
  const explicit = /^текст(?: напоминания)?[: ]+(.+)$/iu.exec(phrase);
  if (explicit) return explicit[1];
  if (input.trim().endsWith('?') || conditions.test(phrase) || /(?:^| )когда /iu.test(phrase)) return;
  if (remind.test(phrase)) {
    const reply = phrase.replace(remind,'');
    if (reminderText.test(reply)) return reply;
  }
  // Without an explicit reminder command only accept a topic or an action for the owner.
  if (/^(?:про|о|об|(?:не )?[\p{L}-]+(?:ть|ться|чь|сти)|зайти|выйти)(?: |$)/iu.test(phrase)) return phrase;
}

export function geoRequest(db: Database, source: string, input: string) {
  return db.transaction(()=>{
    const prior = db.query('SELECT answer,digest FROM geo_requests WHERE source=?').get(source) as
      {answer:string; digest:string|null}|null;
    const digest = createHash('sha256').update(input).digest('hex');
    if (prior) {
      if (prior.digest && prior.digest!==digest) throw new Error('ID реплики уже использован для другого текста');
      return prior.answer;
    }
    const result = handleRequest(db,source,input);
    if (!result) return;
    const answer = typeof result==='string' ? result : result.question;
    db.query('INSERT INTO geo_requests(source,answer,digest,awaitingText) VALUES(?,?,?,?)')
      .run(source,answer,digest,Number(typeof result!=='string'));
    return answer;
  })();
}

function handleRequest(db:Database,source:string,input:string) {
  const phrase = input.trim().replace(/[.!?]+$/, '').replace(/\s+/gu,' ');
  let task = returnTask(phrase);
  const contextualCancel = /^(?:отмена|не надо|отмени(?: (?:это )?напоминание)?)$/iu.test(phrase);
  const cancelPlace = /^отмени напоминание,? (.+)$/iu.exec(phrase)?.[1];
  const homeCancel = !!cancelPlace && (arrival.exec(cancelPlace)?.[0]===cancelPlace ||
    /^(?:при (?:следующем )?возвращении|о возвращении) домой$/iu.test(cancelPlace));
  const topic = /^отмени (?:напоминание )?про (.+)$/iu.exec(phrase)?.[1];
  const cancel = contextualCancel || homeCancel || !!topic;
  const edit = /^лучше напомни (?:мне )?(.+)$/iu.exec(phrase);
  const forget = /^забудь дом$/iu.test(phrase);
  const office = /^я имел(?:а)? в виду офис$/iu.test(phrase);
  const status = /^а ты поставил$/iu.test(phrase);
  const contextual = contextualCancel || !!edit || status || office;
  const previous = contextual ? previousTurn(db,source) : null;
  if (contextualCancel && awaitingText(db,previous)) return 'Напоминание не создано.';
  if (task===undefined && !contextual && !cancel && !forget) {
    task = replyText(input,phrase);
    if (!task || !awaitingText(db,previousTurn(db,source))) return;
  }
  if ((task!==undefined || edit) && conditions.test(phrase))
    return 'Могу напомнить один раз при следующем возвращении без дополнительных условий. Подойдёт?';
  if (task==='') return {question:'Что напомнить при следующем возвращении домой?'};
  const value = task ?? edit?.[1] ?? '';
  const text = value.charAt(0).toUpperCase()+value.slice(1);
  if (text.length>500) return 'Укажи текст до 500 символов.';
  if (task) {
    db.query('INSERT INTO geo_rules(id,source,text) VALUES(?,?,?)').run(crypto.randomUUID(),source,text);
    assignSingle(db);
    const phones = devices(db);
    if (phones.length>1) return 'На каком телефоне напомнить?';
    if (phones.length && db.query("SELECT 1 FROM geo_rules WHERE source=? AND desired='draft'").get(source))
      return 'Телефон занят очисткой дома или уже хранит пять напоминаний. Оставил черновик.';
    return text + (phones[0]?.placeVersion ? '. Жду подтверждения телефона.' : '. Для настройки открой карточку на телефоне.');
  }
  let rules = db.query(`SELECT * FROM geo_rules WHERE desired IN ('active','draft')
    OR (? AND desired='complete' AND observed='fired') ORDER BY rowid DESC`).all(cancel ? 1 : 0) as Rule[];
  if (forget) return 'Проверь связанные напоминания и подтверди удаление дома в карточке.';
  if (contextual) {
    rules = rules.filter(rule => (rule.lastTurn ?? rule.source)===previous);
    if (rules.length!==1) return;
    if (!cancel) db.query('UPDATE geo_rules SET lastTurn=? WHERE id=?').run(source,rules[0].id);
  }
  if (homeCancel) rules = rules.filter(rule=>rule.placeId==='home');
  if (topic) rules = rules.filter(rule=>rule.text.toLowerCase().includes(topic.toLowerCase()));
  if (!rules.length) return;
  if (rules.length>1) return 'Какое напоминание? '+rules.map(r=>r.text).join(', ');
  const rule = rules[0];
  if (office) {
    if (rule.placeId==='home') {
      db.query(`UPDATE geo_rules SET placeId='office',placeVersion=0,rev=rev+1,
        observed='pending',reason=NULL WHERE id=?`).run(rule.id);
      if (rule.deviceId) command(db,rule.id);
    }
    return 'Подтверди офис на телефоне. Место изменится только у этого напоминания.';
  }
  if (status) {
    if (!rule.lastAckAt || rule.observed==='pending') return 'Телефон пока не подтвердил.';
    const responses:Record<string,string> = {
      registered:'Телефон подтвердил регистрацию', wait_exit:rule.placeId==='office' ? 'Жду выхода из офиса' : 'Жду выхода из дома',
      armed:rule.placeId==='office' ? 'Жду возвращения в офис' : 'Жду возвращения домой', paused:'Напоминание приостановлено',
      missed:'Возможен пропущенный приход', unknown:'Положение пока неизвестно',
    };
    return rule.text+' · '+responses[rule.observed]+' · '+new Date(rule.lastAckAt).toLocaleString('ru-RU');
  }
  change(db,{op:edit?'edit':'cancel',id:rule.id,rev:rule.rev,text});
  return rule.deviceId ? 'Жду подтверждения. Телефон ещё может показать прежнее напоминание.' :
    edit ? 'Черновик изменён.' : 'Черновик отменён.';
}

type Rule = {
  id:string; source:string; lastTurn:string|null; text:string; deviceId:string|null; rev:number; desired:string; observed:string;
  placeId:string; placeVersion:number; seq:number; lastAckAt:number|null;
};
const columns = 'id,text,deviceId,rev,desired,observed,placeId,placeVersion,reason,lastAckAt';
function devices(db: Database) {
  return db.query('SELECT deviceId,name,placeVersion FROM geo_devices WHERE identity IS NOT NULL').all() as {deviceId:string,name:string,placeVersion:number}[];
}
function command(db: Database,id:string) {
  db.query('INSERT INTO geo_commands(id,rev,deviceId,operation) SELECT id,rev,deviceId,desired FROM geo_rules WHERE id=?').run(id);
}
function assign(db:Database,id:string,deviceId:string) {
  const phone = devices(db).find(p=>p.deviceId===deviceId);
  check(phone);
  if (db.query("SELECT 1 FROM geo_rules WHERE deviceId=? AND desired='forget' AND observed!='forgotten'").get(deviceId)) return false;
  const {count} = db.query("SELECT count(*) AS count FROM geo_rules WHERE deviceId=? AND desired='active'").get(deviceId) as {count:number};
  if (count>=5) return false;
  db.query("UPDATE geo_rules SET deviceId=?,placeVersion=CASE WHEN placeId='home' THEN ? ELSE 0 END,desired='active',rev=rev+1 WHERE id=?").run(deviceId,phone.placeVersion,id);
  command(db,id);
  return true;
}
function assignSingle(db: Database) {
  const phones = devices(db);
  if (phones.length !== 1) return;

  const waiting = db.query("SELECT id FROM geo_rules WHERE desired='draft' ORDER BY rowid").all() as {id:string}[];
  for (const {id} of waiting) if (!assign(db,id,phones[0].deviceId)) break;
}

class Conflict extends Error {}
function check(ok:unknown): asserts ok {
  if (!ok) throw new Conflict();
}

const delivered = new Set(['fired','posted','done','uncertain']);
const statuses = new Set([...delivered,'registered','paused','wait_exit','unknown','armed','missed','cancelled','forgotten']);
function change(db:Database,data:any) {
  const {id,rev,op} = data;
  check(typeof id==='string' && Number.isSafeInteger(rev));
  const rule = db.query('SELECT * FROM geo_rules WHERE id=? AND rev=?').get(id,rev) as Rule|null;
  if (op==='forget') {
    check(rule?.deviceId && rule.placeId==='home' && rule.desired!=='forget');
    const active = db.query("SELECT id,rev FROM geo_rules WHERE deviceId=? AND placeId='home' AND desired='active'").all(rule.deviceId) as {id:string,rev:number}[];
    check(Array.isArray(data.linked) && data.linked.length===active.length &&
      active.every(r=>data.linked.some((entry:any)=>entry?.id===r.id && entry.rev===r.rev)));
    db.query('UPDATE geo_devices SET placeVersion=0 WHERE deviceId=?').run(rule.deviceId);
    const affected = db.query(`UPDATE geo_rules SET desired='forget',rev=rev+1,placeVersion=0,
      observed=CASE WHEN observed IN (${[...delivered].map(()=>'?').join(',')}) THEN observed ELSE 'pending' END,
      reason=NULL WHERE deviceId=? AND placeId='home' AND observed!='forgotten' RETURNING id`).all(...delivered,rule.deviceId) as {id:string}[];
    for (const item of affected) command(db,item.id);
    return;
  }
  if (op==='assign') {
    check(rule?.desired==='draft' && assign(db,id,data.deviceId));
    return;
  }
  check(rule && ((op==='cancel' && rule.desired==='complete' && rule.observed==='fired') ||
    (!delivered.has(rule.observed) && ['draft','active'].includes(rule.desired))));
  check(op==='cancel' || op==='edit');
  const text = op==='edit' ? data.text?.trim() : rule.text;
  check(text && text.length<=500);
  const desired = op==='cancel' ? 'cancel' : rule.desired;
  const observed = !rule.deviceId && op==='cancel' ? 'cancelled' : 'pending';
  db.query('UPDATE geo_rules SET rev=rev+1,text=?,desired=?,observed=?,reason=NULL WHERE id=?').run(text,desired,observed,id);
  if (rule.deviceId) command(db,id);
}

function receive(db:Database,deviceId:string,event:any) {
  check(Object.keys(event).every(k=>['eventId','id','rev','seq','kind','placeVersion','reason'].includes(k)));
  const {eventId,id,rev,seq,kind,placeVersion} = event;
  check(typeof id==='string' && (placeVersion===undefined || Number.isSafeInteger(placeVersion)));
  check(typeof eventId === 'string' && /^[\w-]{1,128}$/.test(eventId) && Number.isSafeInteger(seq) && seq>0);
  const rule = db.query('SELECT * FROM geo_rules WHERE id=? AND deviceId=?').get(id,deviceId) as Rule|null;
  check(rule && Number.isSafeInteger(rev) && statuses.has(kind));
  check(db.query('SELECT 1 FROM geo_commands WHERE deviceId=? AND id=? AND rev=?').get(deviceId,id,rev));
  check(kind!=='registered' || (Number.isSafeInteger(placeVersion) && placeVersion>0));
  const reason = event.reason ?? null;
  check(reason===null || (typeof reason==='string' && /^[a-zA-Z0-9_-]{1,64}$/.test(reason)));
  const payload = JSON.stringify([deviceId,id,rev,seq,kind,placeVersion,reason]);
  const prior = db.query('SELECT payload FROM geo_receipts WHERE eventId=?').get(eventId) as {payload:string}|null;
  if (prior) {
    check(prior.payload === payload);
    return eventId;
  }
  db.query('INSERT INTO geo_receipts VALUES(?,?)').run(eventId,payload);
  if (rule.observed==='forgotten') return eventId;
  if (kind==='forgotten') {
    check(rule.desired==='forget' && rule.rev===rev);
    db.query("UPDATE geo_rules SET observed='forgotten',lastAckAt=? WHERE id=?").run(Date.now(),id);
    db.query('UPDATE geo_commands SET ack=1 WHERE id=? AND rev=?').run(id,rev);
    return eventId;
  }
  if (rule.observed==='fired' && kind==='paused' && rev===rule.rev && seq>rule.seq) {
    db.query('UPDATE geo_rules SET reason=?,seq=?,lastAckAt=? WHERE id=?').run(reason,seq,Date.now(),id);
    return eventId;
  }
  const final = delivered.has(kind);
  const cancelled = kind==='cancelled';
  // A local cancellation or delivery can race an unacknowledged remote edit.
  if (!final && !cancelled && (rev!==rule.rev || rule.desired!=='active')) return eventId;
  // FIRED reserves delivery. Only the subsequent posting attempt can leave a notification.
  const stoppedBeforePosting = cancelled && rule.observed==='fired';
  if (delivered.has(rule.observed) && !final && !stoppedBeforePosting) return eventId;
  if (rule.observed==='cancelled' && kind==='fired') return eventId;
  if (seq<=rule.seq && (!final || delivered.has(rule.observed))) return eventId;
  let version = rule.placeVersion;
  if (kind==='registered') {
    check(!version || version===placeVersion);
    version = placeVersion;
    if (rule.placeId==='home') db.query('UPDATE geo_devices SET placeVersion=? WHERE deviceId=?').run(version,deviceId);
  }
  const desired = rule.desired==='forget' || rule.desired==='cancel' ? rule.desired :
    cancelled ? 'cancel' : final ? 'complete' : 'active';
  db.query(`UPDATE geo_rules SET observed=?,seq=max(seq,?),placeVersion=?,lastAckAt=?,
    reason=?,desired=? WHERE id=?`).run(kind,seq,version,Date.now(),reason,desired,id);
  db.query('UPDATE geo_commands SET ack=1 WHERE id=? AND rev=?').run(id,rev);
  return eventId;
}

function exchange(db:Database,host:string,identity:string,data:any) {
  let phone:string|null = null;
  let acked:string[] = [];
  if (data && data.op!=='sync') change(db,data);
  else if (data) {
    check(Object.keys(data).every(k=>['op','deviceId','name','version','events'].includes(k)));
    const {deviceId,name,version,events} = data;
    check(data.op==='sync' && version===1 && typeof deviceId==='string' && /^[a-f0-9-]{36}$/i.test(deviceId));
    check(typeof name==='string' && name.length<=100 && Array.isArray(events));
    // Keep retired UUIDs as tombstones. An old outbox must never reclaim a new installation.
    if (!db.query('SELECT 1 FROM geo_devices WHERE deviceId=?').get(deviceId)) {
      check(events.length===0);
      db.query('UPDATE geo_devices SET identity=NULL,placeVersion=0 WHERE identity=?').run(identity);
    }
    const added = db.query('INSERT OR IGNORE INTO geo_devices(deviceId,identity,name) VALUES(?,?,?)').run(deviceId,identity,name);
    check(db.query('SELECT 1 FROM geo_devices WHERE deviceId=? AND identity=?').get(deviceId,identity));
    phone = deviceId;
    acked = events.map(event=>receive(db,deviceId,event));
    if (added.changes) assignSingle(db);
  }
  const reminders = db.query(`SELECT ${columns} FROM geo_rules WHERE ? IS NULL OR (deviceId=? AND observed!='forgotten') ORDER BY rowid DESC`).all(phone,phone);
  return {host,devices:devices(db),reminders,acked};
}

export async function geoResponse(db:Database,host:string,identity:string,request:Request) {
  try {
    check(request.headers.get('X-Secretary-Host')===host);
    check(request.method==='GET' || request.method==='POST');
    const data = request.method==='POST' ? await request.json() : null;
    const result = db.transaction(()=>exchange(db,host,identity,data))();
    return Response.json(result,{headers:{'Cache-Control':'no-store'}});
  } catch (error) {
    if (error instanceof Conflict || error instanceof TypeError || error instanceof SyntaxError)
      return new Response(null,{status:409});
    throw error;
  }
}

// The model may request an operation, but cannot supply a place, text or turn ID.
export function geoTool(db:Database,source:string,input:string,args:Record<string,unknown>) {
  if (Object.keys(args).length!==1) throw new Error('Укажи только op');
  if (args.op==='read') return db.query(`SELECT ${columns} FROM geo_rules ORDER BY rowid DESC`).all();
  if (args.op!=='apply') throw new Error('Неизвестная операция');
  // A slow tool call must never consume a clarification from a newer message.
  if (!db.query('SELECT 1 FROM geo_requests WHERE source=?').get(source)) {
    if (lastOwnerInput(db)?.turn !== source) throw new Error('В чате уже есть новая реплика');
  }
  const answer = geoRequest(db,source,input);
  if (!answer) throw new Error('Нет однозначной просьбы о возвращении домой');
  return answer;
}
