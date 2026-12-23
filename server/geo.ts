import type { Database } from 'bun:sqlite';

// A Host database belongs to one Owner. Location and radio data stay on the phone.
export function initGeo(db: Database) {
  db.run('CREATE TABLE IF NOT EXISTS geo_devices(deviceId TEXT PRIMARY KEY, identity TEXT UNIQUE NOT NULL, name TEXT NOT NULL, placeVersion INTEGER DEFAULT 0)');
  db.run('CREATE TABLE IF NOT EXISTS geo_commands(id TEXT, rev INTEGER, deviceId TEXT, operation TEXT, ack INTEGER, PRIMARY KEY(id,rev))');
  db.run('CREATE TABLE IF NOT EXISTS geo_receipts(eventId TEXT PRIMARY KEY, payload TEXT NOT NULL)');
  db.run(`CREATE TABLE IF NOT EXISTS geo_rules (
    id TEXT PRIMARY KEY, source TEXT UNIQUE NOT NULL, text TEXT NOT NULL,
    rev INTEGER NOT NULL DEFAULT 1, deviceId TEXT, placeId TEXT NOT NULL DEFAULT 'home',
    placeVersion INTEGER NOT NULL DEFAULT 0, desired TEXT NOT NULL DEFAULT 'draft',
    observed TEXT NOT NULL DEFAULT 'pending', reason TEXT, lastAckAt INTEGER, seq INTEGER DEFAULT 0
  )`);
}

export function geoRequest(db: Database, source: string, input: string) {
  const match = /^когда (?:я )?(?:приду|вернусь|приеду|вернусь снова) домой,? напомни (?:мне )?(.+)$/iu.exec(input.trim());
  if (!match) return;
  const task = match[1].replace(/[.!]$/, '').trim();
  if (!task || task.length > 500) return 'Что напомнить? Укажи текст до 500 символов.';
  const text = task[0].toUpperCase() + task.slice(1);
  db.query('INSERT INTO geo_rules(id,source,text) VALUES(?,?,?)').run(crypto.randomUUID(),source,text);
  assignSingle(db);
  return text + '. Где твой дом?';
}

type Rule = {
  id:string; text:string; deviceId:string|null; rev:number; desired:string; observed:string;
  placeVersion:number; seq:number; lastAckAt:number|null;
};
const columns = 'id,text,deviceId,rev,desired,observed,placeId,placeVersion,reason,lastAckAt';
function devices(db: Database) {
  return db.query('SELECT deviceId,name,placeVersion FROM geo_devices').all() as {deviceId:string,name:string,placeVersion:number}[];
}
function command(db: Database,id:string) {
  db.query('INSERT INTO geo_commands(id,rev,deviceId,operation) SELECT id,rev,deviceId,desired FROM geo_rules WHERE id=?').run(id);
}
function assignSingle(db: Database) {
  const phones = devices(db);
  if (phones.length !== 1) return;
  const {deviceId,placeVersion} = phones[0];
  const waiting = db.query("SELECT id FROM geo_rules WHERE desired='draft' ORDER BY rowid").all() as {id:string}[];
  for (const {id} of waiting) {
    db.query("UPDATE geo_rules SET deviceId=?,placeVersion=?,desired='active',rev=rev+1 WHERE id=?").run(deviceId,placeVersion,id);
    command(db,id);
  }
}

class Conflict extends Error {}
function check(ok:unknown): asserts ok {
  if (!ok) throw new Conflict();
}

function receive(db:Database,deviceId:string,event:any) {
  const {eventId,id,rev,seq,kind,placeVersion} = event;
  check(typeof eventId === 'string' && /^[\w-]{1,128}$/.test(eventId) && Number.isSafeInteger(seq) && seq>0);
  const rule = db.query('SELECT * FROM geo_rules WHERE id=? AND deviceId=?').get(id,deviceId) as Rule|null;
  check(rule && rule.rev === rev && kind === 'registered' && Number.isSafeInteger(placeVersion) && placeVersion>0);
  const payload = JSON.stringify([deviceId,id,rev,seq,kind,placeVersion]);
  const prior = db.query('SELECT payload FROM geo_receipts WHERE eventId=?').get(eventId) as {payload:string}|null;
  if (prior) {
    check(prior.payload === payload);
    return eventId;
  }
  db.query('INSERT INTO geo_receipts VALUES(?,?)').run(eventId,payload);
  db.query('UPDATE geo_devices SET placeVersion=? WHERE deviceId=?').run(placeVersion,deviceId);
  db.query('UPDATE geo_rules SET observed=?,seq=?,placeVersion=?,lastAckAt=? WHERE id=?').run(kind,seq,placeVersion,Date.now(),id);
  db.query('UPDATE geo_commands SET ack=1 WHERE id=? AND rev=?').run(id,rev);
  return eventId;
}

function exchange(db:Database,host:string,identity:string,data:any) {
  let phone:string|null = null;
  let acked:string[] = [];
  if (data) {
    const {deviceId,name,version,events} = data;
    check(data.op==='sync' && version===1 && typeof deviceId==='string' && /^[a-f0-9-]{36}$/i.test(deviceId));
    check(typeof name==='string' && name.length<=100 && Array.isArray(events));
    db.query('INSERT OR IGNORE INTO geo_devices(deviceId,identity,name) VALUES(?,?,?)').run(deviceId,identity,name);
    check(db.query('SELECT 1 FROM geo_devices WHERE deviceId=? AND identity=?').get(deviceId,identity));
    phone = deviceId;
    acked = events.map(event=>receive(db,deviceId,event));
    assignSingle(db);
  }
  const reminders = db.query(`SELECT ${columns} FROM geo_rules WHERE ? IS NULL OR deviceId=? ORDER BY rowid DESC`).all(phone,phone);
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
