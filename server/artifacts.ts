import type { Database } from 'bun:sqlite';
import { closeSync, constants, fstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type Version = {id:string, version:number, title:string, created:string, restoredFrom:number|null};

export function versions(db:Database, id:string, session?:number) {
  return db.query<Version, [string,number|null,number|null]>(`SELECT id,version,title,created,restoredFrom FROM html_versions
    WHERE id=? AND (? IS NULL OR session_id=?) ORDER BY version DESC`).all(id,session ?? null,session ?? null);
}

function source(db:Database, id:string, version:number) {
  return db.query<{html:string},[string,number]>('SELECT html FROM html_versions WHERE id=? AND version=?').get(id,version)?.html;
}

function append(db:Database, id:string, session:number, base:number, title:string, html:string, restoredFrom:number|null = null) {
  const result = db.run(`INSERT INTO html_versions(id,session_id,version,title,html,restoredFrom)
    SELECT ?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM html_versions WHERE id=?),0)=?`,
    [id,session,base+1,title,html,restoredFrom,id,base]);
  if (!result.changes) throw new Error('Документ изменён. Получите актуальную версию через checkout.');
  return {id,version:base+1,title};
}

function expireCheckout(path:string) {
  const remaining = statSync(path).birthtimeMs + 24*60*60*1000 - Date.now();
  setTimeout(() => {
    try { rmSync(path,{recursive:true,force:true}); }
    catch { console.warn('Не удалось удалить временную копию HTML'); }
  },Math.max(0,remaining)).unref();
}

export function resumeCheckouts(root:string) {
  const base = join(root,'html-checkouts');
  if (!statSync(base,{throwIfNoEntry:false})?.isDirectory()) return;
  for (const dir of readdirSync(base,{withFileTypes:true})) {
    if (!dir.isDirectory() || !/^\d+$/.test(dir.name)) continue;
    for (const item of readdirSync(join(base,dir.name),{withFileTypes:true})) {
      if (item.isDirectory() && /^edit-[a-zA-Z0-9]{6}$/.test(item.name)) expireCheckout(join(base,dir.name,item.name));
    }
  }
}

export function discardCheckouts(root:string, session:number) {
  rmSync(join(root,'html-checkouts',String(session)),{recursive:true,force:true});
}

export function editArtifact(db:Database, session:number, root:string, args:any, file?:string) {
  if (args.action === 'list') return db.query(`SELECT id,title,MAX(version) AS version FROM html_versions
    WHERE session_id=? GROUP BY id ORDER BY MAX(rowid) DESC`).all(session);
  const create = args.action === 'create';
  const id = create ? crypto.randomUUID() : args.id;
  if (typeof id !== 'string') throw new Error('Укажите id документа');
  const current = versions(db,id,session)[0];
  if (!create && !current) throw new Error('Документ не найден');
  if (args.action === 'checkout') {
    const dir = join(root,'html-checkouts',String(session));
    mkdirSync(dir,{recursive:true,mode:0o700});
    const temp = mkdtempSync(join(dir,'edit-'));
    const path = join(temp,'index.html');
    expireCheckout(temp);
    writeFileSync(path,source(db,id,current.version)!,{mode:0o600,flag:'wx'});
    return {...current,path};
  }
  if (!create && args.action !== 'update') throw new Error('Неизвестное действие');
  if (!create && args.baseVersion !== current.version) throw new Error('Сначала получите текущую версию через checkout');
  const title = args.title ?? current?.title;
  if (typeof title !== 'string' || !title.trim() || title.length > 120) throw new Error('Укажите название до 120 символов');
  if (!file || !/\.html?$/i.test(file)) throw new Error('Нужен один файл HTML');
  const fd = openSync(file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > 3*1024*1024) throw new Error('Нужен непустой HTML до 3 МБ');
    const html = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(readFileSync(fd));
    return append(db,id,session,current?.version ?? 0,title.trim(),html);
  } finally { closeSync(fd); }
}

export function artifactResponse(db:Database, request:Request, path:string, changed:(id:string)=>void) {
  const headers = {'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'};
  const missing = () => new Response(null,{status:404,headers});
  const match = /^\/api\/artifacts\/([a-f0-9-]{36})(?:\/versions\/([1-9]\d*)(?:\/(restore|download))?)?$/.exec(path);
  if (!match) return missing();
  const [,id,number,action] = match;
  const history = versions(db,id);
  const latest = history[0]?.version;
  const selected = history.find(v=>v.version === (number ? Number(number) : latest));
  if (!selected) return missing();
  const html = source(db,id,selected.version)!;
  if (action === 'restore' && request.method === 'POST') {
    if (request.headers.get('If-Match') !== '"'+latest+'"') return new Response(null,{status:412,headers});
    const {session_id} = db.query('SELECT session_id FROM html_versions WHERE id=? LIMIT 1').get(id) as {session_id:number};
    const result = append(db,id,session_id,latest,selected.title,html,selected.version);
    changed(id);
    return Response.json(result,{headers});
  }
  if (request.method !== 'GET' || action === 'restore') return missing();
  if (action === 'download') return new Response(html,{headers:{...headers,'Content-Type':'text/html; charset=utf-8',
    'Content-Disposition':'attachment; filename="document-v'+selected.version+'.html"', 'Content-Security-Policy':"sandbox; default-src 'none'; frame-ancestors 'none'"}});
  return Response.json({...selected,latest,history,html},{headers});
}
