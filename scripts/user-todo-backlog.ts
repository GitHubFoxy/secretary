// Run offline on a copy first. No command modifies the Markdown directory.
import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { prepareTodos, normalized } from '../server/todos';

function parse(backlog:string, log:string) {
  const tasks:{source:string; text:string; project:string; status:string}[] = [];
  let project = '';
  for (const [i,line] of backlog.split(/\r?\n/).entries()) {
    if (!line.trim() || line.startsWith('# ')) continue;
    if (line.startsWith('## ')) { project = line.slice(3).trim(); continue; }
    const match = /^\d+\.\s+(.+)$/.exec(line);
    if (match) tasks.push({source:'open:'+i,text:match[1],project,status:'todo'});
    else if (/^\s+/.test(line) && tasks.length) tasks.at(-1)!.text += '\n'+line;
    else throw Error('Неизвестный формат backlog.md, строка '+(i+1));
  }
  const lines = log.split(/\r?\n/);
  const archive = lines.findIndex(s=>s.trim()==='## Архив выполненных задач');
  if (archive<0 || !tasks.length) throw Error('Не найден архив или список');
  for (const [i,line] of lines.entries()) {
    if (i<=archive || !line.trim()) continue;
    if (!line.startsWith('- ')) throw Error('Неизвестный формат архива, строка '+(i+1));
    tasks.push({source:'done:'+i,text:line.slice(2),project:'',status:'done'});
  }
  if (tasks.some(t=>!t.text.trim() || t.text.length>8000 || t.project.length>100)) throw Error('Проверьте длину полей');
  return {tasks,actions:lines.slice(0,archive).filter(s=>s.startsWith('- ')).length};
}

export function migrate(db: Database, folder:string, action:string, backup?:string) {
  const read = (file:string) => new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(readFileSync(join(folder,file)));
  const backlog = read('backlog.md'), log = read('log.md');
  const {tasks,actions} = parse(backlog,log);
  if (!['import','verify','rollback'].includes(action)) throw Error('Нужны import, verify или rollback');
  if (action==='import') {
    if (!backup) throw Error('Нужен новый каталог резервной копии');
    mkdirSync(backup,{mode:0o700});
    for (const [name,text] of [['backlog.md',backlog],['log.md',log]]) {
      writeFileSync(join(backup,name),text,{flag:'wx',mode:0o600});
      if (readFileSync(join(backup,name),'utf8')!==text) throw Error('Ошибка резервирования');
    }
    // VACUUM INTO can renumber the implicit rowids used as chat cursors.
    const copy = Bun.spawnSync(['sqlite3','-readonly',resolve(db.filename),'.backup before.sqlite'], {cwd:backup});
    if (copy.exitCode!==0) throw Error('Ошибка резервирования SQLite');
    const before = new Database(join(backup,'before.sqlite'),{readonly:true});
    try {
      if (before.query('PRAGMA quick_check').values()[0][0]!=='ok') throw Error('Копия SQLite повреждена');
    } finally { before.close(); }
  }
  return db.transaction(() => {
    if (action==='import') {
      prepareTodos(db);
      db.run('CREATE TABLE IF NOT EXISTS user_todo_backlog (id INTEGER PRIMARY KEY CHECK(id=1), backlog TEXT NOT NULL, log TEXT NOT NULL)');
      if (!db.query('SELECT 1 FROM user_todo_backlog').get()) {
        const active = db.query<{text:string;project:string},[]>("SELECT text,project FROM user_todos WHERE status!='done'").all();
        const keys = new Set(active.map(t=>JSON.stringify([normalized(t.text),normalized(t.project)])));
        for (const t of tasks.filter(t=>t.status!=='done')) {
          const key = JSON.stringify([normalized(t.text),normalized(t.project)]);
          if (keys.has(key)) throw Error('Совпадение активных дел. Сверьте данные перед импортом');
          keys.add(key);
        }
        db.run('INSERT INTO user_todo_backlog VALUES(1,?,?)',[backlog,log]);
        const insert = db.query('INSERT INTO user_todos(source,text,project,status) VALUES(?,?,?,?)');
        for (const t of tasks) insert.run(t.source,t.text,t.project,t.status);
      }
    }
    const src = db.query('SELECT 1 FROM user_todo_backlog WHERE backlog=? AND log=?').get(backlog,log);
    const rows = db.query('SELECT source,text,project,status,version FROM user_todos WHERE source IS NOT NULL ORDER BY id').all();
    if (!src || JSON.stringify(rows)!==JSON.stringify(tasks.map(t=>({...t,version:1}))))
      throw Error('Исходные или импортированные данные изменились. Операция отменена');
    if (action==='rollback') {
      db.run('DELETE FROM user_todos WHERE source IS NOT NULL');
      db.run('DELETE FROM user_todo_backlog');
    }
    const done = tasks.filter(t=>t.status==='done').length;
    return {action,open:tasks.length-done,done,actions,verified:tasks.length};
  })();
}

if (import.meta.main) {
  const [action,file,folder,backup] = process.argv.slice(2);
  if (!file || !folder || !existsSync(file)) throw Error('import|verify|rollback БД ПАПКА_BACKLOG [НОВАЯ_КОПИЯ]');
  const db = new Database(resolve(file),action==='verify' ? {readonly:true} : {readwrite:true});
  try { console.log(JSON.stringify(migrate(db,folder,action,backup))); }
  finally { db.close(); }
}
