import { Database } from 'bun:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';

export function runningRevision() {
  const root=join(import.meta.dir,'..');
  if (existsSync(join(root,'.git'))) {
    const git=Bun.spawnSync(['git','rev-parse','HEAD'],{cwd:root,env:{PATH:process.env.PATH}});
    if (git.exitCode!==0) throw Error('Нет версии Host');
    return git.stdout.toString().trim();
  }
  return readFileSync(join(root,'.release-sha256'),'utf8').trim();
}

export function observeUpdate(db:Database) {
  if (!db.query('SELECT 1 FROM release_wait LIMIT 1').get()) return;
  let revision='';
  try { revision=runningRevision(); }
  catch { console.warn('Версия Host неизвестна, продолжение приостановлено'); }
  // A different (or unreadable) installation revokes the receipt even if the old SHA returns.
  db.run(`UPDATE release_wait SET restarted=(revision=?1 AND revision!=''),
    verified=CASE WHEN revision=?1 AND revision!='' THEN verified ELSE 0 END`,[revision]);
}

// The ticket identifies one installation, even when re-installing the same revision.
export function verifyUpdate(db:Database,ticket:string,revision:string) {
  const result=db.query(`UPDATE release_wait SET verified=1
    WHERE ticket=? AND revision=? AND restarted=1`).run(ticket,revision);
  if (!result.changes) throw Error('Нет ожидания для этого выпуска и запущенной версии');
}

export function recordUpdate(ticket:string,revision:string) {
  if (!ticket || !revision) throw Error('Нужны идентификатор выпуска и SHA');
  const db=new Database(join(homedir(),'.secretary','secretary.sqlite'),{create:false,readwrite:true});
  try {
    db.run('PRAGMA busy_timeout=5000');
    verifyUpdate(db,ticket,revision);
  } finally { db.close(); }
}

// Run with the outgoing code while the service is stopped, before switching back.
export function revokeUpdateReceipts() {
  const db=new Database(join(homedir(),'.secretary','secretary.sqlite'),{create:false,readwrite:true});
  try {
    db.transaction(()=>{
      for (const table of ['release_wait','update_wait']) {
        if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table))
          db.run(`UPDATE ${table} SET verified=0,restarted=0`);
      }
    })();
  } finally { db.close(); }
}

if (import.meta.main) {
  if (process.argv[2]==='--before-rollback' && process.argv.length===3) revokeUpdateReceipts();
  else recordUpdate(process.argv[2],process.argv[3]);
}
