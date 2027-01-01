import { homedir } from 'node:os';
import { Database } from 'bun:sqlite';
import { createPublicKey, randomBytes, verify } from 'node:crypto';

type Challenge = {
  action: 'bind' | 'login';
  origin: string;
  device: string;
  challenge: string;
  expiresAt: number;
};
type Key = { owner: string; publicKey: string; generation: string };
type Pending = {
  request: Challenge;
  revision: number;
  owner: string;
  browser?: string;
  generation?: string;
  approved?: boolean;
};
const nonce = () => randomBytes(32).toString('base64url');

function verified(r: Challenge, publicKey: unknown, signature: unknown) {
  if (typeof publicKey !== 'string' || typeof signature !== 'string' ||
      publicKey.length > 160 || signature.length > 100) return false;
  try {
    const key = createPublicKey({type:'spki', format:'der', key:Buffer.from(publicKey,'base64url')});
    const proof = Buffer.from(signature,'base64url');
    const data = ['SecretaryConnect/v1',r.action,r.origin,r.device,r.challenge,r.expiresAt].join('\n');
    return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1' &&
      key.export({type:'spki',format:'der'}).toString('base64url') === publicKey &&
      proof.toString('base64url') === signature && verify('sha256',Buffer.from(data),key,proof);
  } catch { return false; }
}

function deviceName(agent: string) {
  const browser = /Firefox\//.test(agent) ? 'Firefox' : /Chrome\//.test(agent) ? 'Chrome' : 'Браузер';
  const os = /Android|Windows|Linux|Macintosh|iPhone/.exec(agent)?.[0];
  return os ? browser + ' (' + os + ')' : browser;
}

function reply(status: string, fields = {}, cookie?: string) {
  const headers = new Headers({'Cache-Control':'no-store'});
  if (cookie) headers.set('Set-Cookie',cookie);
  return Response.json({status,...fields},{headers});
}

export function openConnect(db: Database, identity: (req:Request)=>string|null, issueCookie: ()=>string) {
  db.run(`CREATE TABLE IF NOT EXISTS connect_keys (
    origin TEXT PRIMARY KEY, owner TEXT NOT NULL, publicKey TEXT NOT NULL, generation TEXT NOT NULL
  )`);
  db.run('CREATE TABLE IF NOT EXISTS connect_resets (origin TEXT PRIMARY KEY, revision INTEGER NOT NULL)');
  // In-flight approvals deliberately do not survive a Core restart.
  const pending = new Map<string, Pending>();
  const attempts = new Map<string, {count:number; until:number}>();

  function handle(req: Request, origin: string, client: string, body: Record<string,unknown>) {
    const now = Date.now();
    // A local reset runs in another process. Check its revision under the same
    // write lock as bind/claim, including when there was no key to delete.
    const reset = db.query('SELECT revision FROM connect_resets WHERE origin=?').get(origin) as {revision:number}|null;
    const revision = reset?.revision ?? 0;
    for (const [id,p] of pending) {
      if (p.request.expiresAt <= now || (p.request.origin === origin && p.revision !== revision)) pending.delete(id);
    }
    const owner = identity(req);
    const key = db.query('SELECT * FROM connect_keys WHERE origin=?').get(origin) as Key|null;
    const browser = req.headers.get('cookie')?.match(/(?:^|;\s*)__Host-connect=([\w-]{43})(?:;|$)/)?.[1];
    const {op,id,challenge,publicKey,signature} = body;
    if (op === 'state') return reply(!owner ? 'guest' : !key ? 'unbound' : key.owner === owner ? 'bound' : 'other');
    if (op === 'start' || op === 'bind') {
      const login = op === 'start';
      if (login ? !!owner || !key : !owner || !!key) return reply('unavailable');
      for (const [ip,a] of attempts) if (a.until <= now) attempts.delete(ip);
      const rate = attempts.get(client) ?? {count:0,until:now+60_000};
      if (rate.count >= 12 || attempts.size >= 512 || pending.size >= 256) return reply('limited');
      rate.count++;
      attempts.set(client,rate);
      for (const [id,p] of pending) {
        if (p.request.origin !== origin) continue;
        if (login ? browser && p.browser === browser : p.request.action === 'bind' && p.owner === owner) pending.delete(id);
      }
      const ref = randomBytes(5).toString('hex').toUpperCase();
      if (pending.has(ref)) return reply('unavailable');
      const request: Challenge = {
        origin, action: login ? 'login' : 'bind', challenge:nonce(), expiresAt:now+90_000,
        device: login ? deviceName(req.headers.get('user-agent') ?? '') + ' ' + ref : 'Android',
      };
      if (!login) {
        pending.set(ref,{request,revision,owner:owner!});
        return reply('confirm',{id:ref,request});
      }
      const ticket = nonce();
      pending.set(ref,{request,revision,owner:key!.owner,generation:key!.generation,browser:ticket});
      return reply('waiting',{id:ref,device:request.device,expiresAt:request.expiresAt},
        `__Host-connect=${ticket}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=90`);
    }
    if (!owner && !browser) return reply('unavailable');
    if (op === 'revoke' && key && key.owner === owner) {
      db.run('DELETE FROM connect_keys WHERE origin=? AND owner=?',[origin,owner]);
      for (const [id,p] of pending) if (p.request.origin === origin) pending.delete(id);
      return reply('revoked');
    }
    if (typeof id !== 'string') return reply('unavailable');
    const p = pending.get(id);
    if (!p || p.request.origin !== origin) return reply('stale');
    const login = p.request.action === 'login';
    if (login ? !key || key.generation !== p.generation : !!key) return reply('stale');
    if (!owner) {
      if (!login || p.browser !== browser) return reply('unavailable');
      if (op === 'cancel') {
        pending.delete(id);
        return reply('cancelled');
      }
      if (op !== 'claim') return reply('unavailable');
      if (!p.approved) return reply('waiting');
      pending.delete(id);
      if (!db.query('SELECT 1 FROM devices WHERE token=?').get(p.owner)) return reply('stale');
      return reply('signed-in',{},issueCookie());
    }
    if (owner !== p.owner) return reply('unavailable');
    if (op === 'cancel') {
      pending.delete(id);
      return reply('cancelled');
    }
    if (p.approved) return reply('stale');
    if (op === 'inspect' && login) return reply('confirm',{id,request:p.request});
    if (op !== 'finish' || challenge !== p.request.challenge) return reply('stale');
    pending.delete(id);
    if ((login && key?.publicKey !== publicKey) || !verified(p.request,publicKey,signature)) return reply('invalid');
    if (Date.now() >= p.request.expiresAt) return reply('stale');
    if (!login) {
      db.run('INSERT INTO connect_keys VALUES (?,?,?,?)',[origin,owner,publicKey as string,nonce()]);
      return reply('bound');
    }
    p.approved = true;
    pending.set(id,p);
    return reply('approved');
  }

  return async (req:Request, client:string) => {
    const origin = req.headers.get('origin');
    if (req.method !== 'POST' || !origin || origin.length > 64 ||
        origin !== 'https://' + new URL(req.url).host || req.headers.get('content-type') !== 'application/json')
      return new Response(null,{status:403});
    const size = Number(req.headers.get('content-length'));
    if (!size || size > 2048) return new Response(null,{status:413});
    const body = await req.json().catch(()=>null);
    if (!body || typeof body !== 'object') return new Response(null,{status:400});
    return db.transaction(()=>handle(req,origin,client,body)).immediate();
  };
}

// Local CLI only. Never expose this operation through the HTTP handler.
if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const url = URL.parse(args[0] ?? '');
  if (args.length !== 1 || !url || url.protocol !== 'https:' || url.origin.length > 64 ||
      (args[0] !== url.origin && args[0] !== url.origin + '/')) {
    console.error('Укажите точный адрес Host, например secretary connect-reset https://host.example');
    process.exit(2);
  }
  try {
    const db = new Database(`${homedir()}/.secretary/auth.sqlite`, {readwrite:true, create:false});
    try {
      db.run('PRAGMA busy_timeout = 5000');
      db.transaction(() => {
        db.run('DELETE FROM connect_keys WHERE origin=?', [url.origin]);
        db.run(`INSERT INTO connect_resets VALUES (?, 1)
          ON CONFLICT(origin) DO UPDATE SET revision = revision + 1`, [url.origin]);
      }).immediate();
    } finally { db.close(); }
    console.log(`Connect сброшен для ${url.origin}. Незавершённые запросы отменены. Действующие сессии сохранены.`);
  } catch {
    console.error('Не удалось сбросить Connect. Проверьте профиль и версию Core на Host.');
    process.exitCode = 1;
  }
}
