import { Database } from 'bun:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Only the installer commits success, after its independent service checks.
// A restart alone arms the ticket but cannot release a waiting assignment.
export function verifyUpdate(db:Database, tickets:string[]) {
  db.transaction(()=>{
    for (const ticket of tickets) {
      const result=db.query(`UPDATE update_wait SET verified=1
        WHERE ticket=? AND restarted=1`).run(ticket);
      if (!result.changes) throw Error('Нет ожидания обновления после рестарта');
    }
  })();
}

export function recordUpdate(tickets:string[]) {
  if (!tickets.length) throw Error('Нужен идентификатор ожидания');
  const db=new Database(join(homedir(),'.secretary','secretary.sqlite'),{create:false,readwrite:true});
  try {
    db.run('PRAGMA busy_timeout=5000');
    verifyUpdate(db,tickets);
  } finally { db.close(); }
}

if (import.meta.main) recordUpdate(process.argv.slice(2));
