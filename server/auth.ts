import { openConnect } from './connect';
import { Database } from 'bun:sqlite';
import { randomBytes, randomInt, createHash } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export const sessionCookie = (token:string) =>
  `secretary=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=31536000`;

export function openAuth(folder: string) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const db = new Database(`${folder}/auth.sqlite`, { create: true });
  chmodSync(`${folder}/auth.sqlite`, 0o600);
  db.run('PRAGMA busy_timeout = 5000');
  db.run('PRAGMA journal_mode = WAL');
  db.run('CREATE TABLE IF NOT EXISTS pairing (code TEXT NOT NULL, expires INTEGER NOT NULL)');
  db.run('CREATE TABLE IF NOT EXISTS devices (token TEXT PRIMARY KEY)');
  db.run('CREATE TABLE IF NOT EXISTS pairing_rate (client TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL)');
  function createCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const code = Array.from({length: 8}, () => alphabet[randomInt(alphabet.length)]).join('');
    db.transaction(() => {
      db.run('DELETE FROM pairing');
      db.run('INSERT INTO pairing VALUES (?, ?)', [hash(code), Date.now() + 10 * 60_000]);
    })();
    return `${code.slice(0, 4)}-${code.slice(4)}`;
  }
  function issue() {
    const token = randomBytes(32).toString('hex');
    db.run('INSERT INTO devices VALUES (?)', [hash(token)]);
    return token;
  }
  function pair(input: string, client: string) {
    const code = input.toUpperCase().replaceAll('-', '').trim();
    return db.transaction(() => {
      const now = Date.now();
      db.run('DELETE FROM pairing_rate WHERE expires <= ?', [now]);
      const attempts = db.query('SELECT count FROM pairing_rate WHERE client = ?').get(client) as {count:number} | null;
      if (attempts && attempts.count >= 10) return null;
      db.run('INSERT INTO pairing_rate VALUES (?, 1, ?) ON CONFLICT(client) DO UPDATE SET count = count + 1', [client, now + 60_000]);
      if (!/^[A-Z2-9]{8}$/.test(code)) return null;
      const result = db.query('DELETE FROM pairing WHERE code = ? AND expires > ?').run(hash(code), Date.now());
      if (!result.changes) return null;
      return issue();
    })();
  }
  function identity(request: Request) {
    const token = request.headers.get('cookie')?.match(/(?:^|;\s*)secretary=([a-f0-9]{64})(?:;|$)/)?.[1];
    return token && active(hash(token)) ? hash(token) : null;
  }
  function pairedDevice(request: Request) {
    const token = request.headers.get('cookie')?.match(/(?:^|;\s*)secretary=([a-f0-9]{64})(?:;|$)/)?.[1];
    if (!token) return;
    const row=db.query('SELECT rowid AS id FROM devices WHERE token = ?').get(hash(token)) as {id:number}|null;
    return row ? 'device-'+row.id : undefined;
  }
  const connect = openConnect(db, identity, () => sessionCookie(issue()));
  function uploadScope(identity:string) { return hash('upload:' + identity); }
  function active(identity:string) { return !!db.query('SELECT 1 FROM devices WHERE token = ?').get(identity); }
  return {connect, uploadScope, active, identity, createCode, pair, pairedDevice, authorized:(request:Request)=>!!pairedDevice(request)};
}

let defaultAuth: ReturnType<typeof openAuth> | undefined;
const auth = () => defaultAuth ??= openAuth(`${homedir()}/.secretary`);
export const createCode = () => auth().createCode();
export const pair = (input: string, client: string) => auth().pair(input, client);

if (import.meta.main) console.log(`Код сопряжения (действует 10 минут): ${createCode()}`);
