import type { Database } from 'bun:sqlite';

export type Todo = {
  id:number; text:string; project:string; status:'todo'|'doing'|'done'; version:number;
};

export function prepareTodos(db: Database) {
  db.run(`CREATE TABLE IF NOT EXISTS user_todos (
    id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, project TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('todo','doing','done')), version INTEGER NOT NULL DEFAULT 1,
    source TEXT UNIQUE
  )`);
}

function field(value:unknown, max:number) {
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) throw Error('Некорректное поле');
  return value.trim();
}

export const normalized = (s:string) => s.normalize('NFC').toLowerCase().replace(/\s+/gu,' ').trim();
const columns = 'id,text,project,status,version';

export function todos(db:Database, cmd:any) {
  const list = () => db.query<Todo,[]>(`SELECT ${columns} FROM user_todos ORDER BY id`).all();
  const get = () => {
    if (!Number.isSafeInteger(cmd.id)) throw Error('Укажите номер дела');
    const item = db.query<Todo,[number]>(`SELECT ${columns} FROM user_todos WHERE id=?`).get(cmd.id);
    if (!item) throw Error('Дело не найдено');
    return item;
  };
  if (cmd.action === 'list') {
    const query = normalized(field(cmd.query ?? '',500));
    return {items:list().filter(t => (cmd.project===undefined || cmd.project===t.project)
      && normalized(t.text+' '+t.project).includes(query))};
  }
  if (cmd.action === 'get') return {items:[get()]};
  return db.transaction(() => {
    if (cmd.action === 'delete') {
      const current = get();
      if (current.version !== cmd.version) throw Error('Дело изменилось. Обновите список');
      db.run('DELETE FROM user_todos WHERE id=?',[current.id]);
      return {items:[current]};
    }
    const add = cmd.action === 'add';
    if (!add && cmd.action !== 'edit') throw Error('Неизвестная операция');
    const current = add ? undefined : get();
    if (current && current.version !== cmd.version) throw Error('Дело изменилось. Обновите список');
    const status = cmd.status ?? current?.status ?? 'todo';
    const project = field(cmd.project ?? current?.project ?? '',100);
    const texts = add ? cmd.texts : [cmd.text ?? current?.text];
    if (!['todo','doing','done'].includes(status) || !Array.isArray(texts) || !texts.length || texts.length>100)
      throw Error('Проверьте список и статус');
    const items:Todo[] = [];
    const existing = list();
    for (const raw of texts) {
      const text = field(raw,8000);
      if (!text) throw Error('Введите дело');
      const duplicate = existing.find(t => t.id!==current?.id && t.status!=='done' && status!=='done'
        && normalized(t.project)===normalized(project) && normalized(t.text)===normalized(text));
      if (duplicate) throw Error('Уже есть дело №'+duplicate.id+'. Изменения не сохранены');
      const item = current
        ? db.query(`UPDATE user_todos SET text=?,project=?,status=?,version=version+1 WHERE id=? RETURNING ${columns}`).get(text,project,status,current.id)
        : db.query(`INSERT INTO user_todos(text,project,status) VALUES(?,?,?) RETURNING ${columns}`).get(text,project,status);
      existing.push(item as Todo);
      items.push(item as Todo);
    }
    return {items};
  }).immediate();
}

// One short-lived terminal grant per Host. The assistant uses a separate per-turn capability.
export function todoAccess(db:Database, changed:()=>void) {
  let key = '', until = 0;
  return {
    grant() {
      key = crypto.randomUUID();
      until = Date.now()+900_000;
      return {key};
    },
    authorized(req:Request, turnKey?:string) {
      const header = req.headers.get('authorization');
      return (!!turnKey && header === 'Bearer '+turnKey) || (Date.now()<until && header === 'Bearer '+key);
    },
    run(cmd:any) {
      const result = todos(db,cmd);
      if (!['list','get'].includes(cmd.action)) changed();
      return result;
    },
  };
}
