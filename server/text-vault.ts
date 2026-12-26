import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync,
  renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

type Revision = { name:string; version:number; restored:number|null; digest:string };
type Entry = { name:string; text:string; version:number; versions:number[] };
type State = { epoch:number; total:number };

function check(condition:unknown): asserts condition {
  if (!condition) throw Error('Нарушена целостность хранилища текстовых навыков');
}

function hash(...values:unknown[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

function sync(path:string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function directory(path:string, create=false) {
  if (create && !lstatSync(path,{throwIfNoEntry:false})) {
    mkdirSync(path,{mode:0o700});
    sync(dirname(path));
  }
  const stat = lstatSync(path);
  check(stat.isDirectory() && stat.uid===process.getuid!() && !(stat.mode & 0o077) && realpathSync(path)===path);
}

function prepareRoot(root:string) {
  check(root===resolve(root) && root!=='/');
  const missing:string[] = [];
  let parent = dirname(root);
  while (!lstatSync(parent,{throwIfNoEntry:false})) {
    missing.push(parent);
    parent = dirname(parent);
  }
  check(realpathSync(parent)===parent);
  for (const path of missing.reverse()) directory(path,true);
  directory(root,true);
}

function read(path:string) {
  const stat = lstatSync(path);
  check(stat.isFile() && stat.nlink===1 && stat.uid===process.getuid!() && !(stat.mode & 0o077));
  const bytes = readFileSync(path);
  const text = bytes.toString('utf8');
  check(bytes.equals(Buffer.from(text)));
  return text;
}

function publish(path:string, text:string) {
  const tmp = dirname(path)+'/'+randomUUID()+'.tmp';
  writeFileSync(tmp,text,{flag:'wx',mode:0o600});
  try {
    sync(tmp);
    renameSync(tmp,path);
  } catch (error) {
    unlinkSync(tmp);
    throw error;
  }
  sync(dirname(path));
}

function validName(name:string) {
  return typeof name==='string' && !!name.trim() && name!=='.' && name!=='..' &&
    !/[\/\\\x00-\x1f]/.test(name) && Buffer.from(name).toString()===name;
}

export class TextVault {
  constructor(private db:Database, private root:string) {
    db.transaction(()=>{
      prepareRoot(root);
      db.exec(`
        CREATE TABLE IF NOT EXISTS text_vault_scopes(
          scope TEXT PRIMARY KEY NOT NULL, epoch INTEGER NOT NULL, total INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS text_vault_log(
          scope TEXT NOT NULL, epoch INTEGER NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL,
          restored INTEGER, digest TEXT NOT NULL, created_at INTEGER NOT NULL,
          PRIMARY KEY(scope,epoch,name,version)
        ) STRICT;
      `);
    }).immediate();
  }

  // All readers and writers use the same SQLite lock, including across Host processes.
  // Publish the epoch fence before COMMIT. A split or a stale DB must never reopen an older epoch.
  private access<T>(scope:string, epoch:number, action:(dir:string,total:number)=>T):T {
    if (typeof scope!=='string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(scope) ||
        !Number.isSafeInteger(epoch) || epoch<0) throw Error('Некорректная область текстовых навыков');
    return this.db.transaction(()=>{
      directory(this.root);
      const dir = this.root+'/'+scope;
      const state = this.db.query('SELECT epoch,total FROM text_vault_scopes WHERE scope=?').get(scope) as State|null;
      directory(dir,!state);
      const fence = dir+'/epoch';
      if (state) {
        check(read(fence)===hash(scope,state.epoch));
        if (epoch<state.epoch) throw Error('Устаревшее поколение текстовых навыков');
      } else check(!lstatSync(fence,{throwIfNoEntry:false}));
      if (state?.epoch===epoch) return action(dir,state.total);

      this.db.run('INSERT OR REPLACE INTO text_vault_scopes(scope,epoch,total) VALUES(?,?,0)',[scope,epoch]);
      const result = action(dir,0);
      publish(fence,hash(scope,epoch));
      return result;
    }).immediate();
  }

  private history(scope:string, epoch:number, dir:string, total:number) {
    const rows = this.db.query(`SELECT name,version,restored,digest FROM text_vault_log
      WHERE scope=? AND epoch=? ORDER BY name,version`).all(scope,epoch) as Revision[];
    check(rows.length===total);
    const entries = new Map<string,string[]>();
    for (const {name,version,restored,digest} of rows) {
      const texts = entries.get(name) ?? [];
      check(validName(name) && version===texts.length+1 && /^[a-f0-9]{64}$/.test(digest));
      const folder = dir+'/'+digest;
      directory(folder);
      const text = read(folder+'/SKILL.md');
      check(digest===hash(scope,epoch,name,version,restored,text));
      if (restored!==null) check(texts[restored-1]===text);
      texts.push(text);
      entries.set(name,texts);
    }
    return entries;
  }

  list(scope:string, epoch:number):Entry[] {
    return this.access(scope,epoch,(dir,total)=>
      Array.from(this.history(scope,epoch,dir,total),([name,texts])=>({
        name, text:texts[texts.length-1], version:texts.length, versions:texts.map((_,i)=>i+1),
      })));
  }

  save(scope:string, epoch:number, name:string, text:string, expected:number):void {
    if (typeof text!=='string' || Buffer.from(text).toString()!==text) throw Error('Некорректный текст');
    this.append(scope,epoch,name,expected,text,null);
  }

  rollback(scope:string, epoch:number, name:string, version:number, expected:number):void {
    if (!Number.isSafeInteger(version) || version<1 || version>=expected) throw Error('Нет предыдущей версии');
    this.append(scope,epoch,name,expected,null,version);
  }

  private append(scope:string, epoch:number, name:string, expected:number, body:string|null, restored:number|null) {
    if (!validName(name) || !Number.isSafeInteger(expected) || expected<0) throw Error('Некорректное имя или версия');
    this.access(scope,epoch,(dir,total)=>{
      const texts = this.history(scope,epoch,dir,total).get(name) ?? [];
      if (texts.length!==expected) throw Error('Версия текстового навыка изменилась');
      const version = expected+1;
      const text = restored===null ? body : texts[restored-1];
      check(typeof text==='string');
      const digest = hash(scope,epoch,name,version,restored,text);
      const folder = dir+'/'+digest;
      directory(folder,true);
      const file = folder+'/SKILL.md';
      // A crash before COMMIT can leave an unreferenced object. Reuse only identical bytes.
      if (!lstatSync(file,{throwIfNoEntry:false})) publish(file,text);
      check(read(file)===text);
      this.db.run(`INSERT INTO text_vault_log(scope,epoch,name,version,restored,digest,created_at)
        VALUES(?,?,?,?,?,?,?)`,[scope,epoch,name,version,restored,digest,Date.now()]);
      this.db.run('UPDATE text_vault_scopes SET total=total+1 WHERE scope=?',[scope]);
    });
  }
}
