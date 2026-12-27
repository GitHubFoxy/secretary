import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';

const maxItems = 128;
export const maxBytes = 512 * 1024;

function check(condition: unknown, message = 'Некорректный формат пакета Hermes'): asserts condition {
  if (!condition) throw new Error(message);
}

function fields(value: unknown, names: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value));
  check(Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name)));
}

function slug(value: unknown): asserts value is string {
  check(typeof value === 'string' && value.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value));
}

function parseItem(item: unknown) {
  check(item && typeof item === 'object' && 'kind' in item && 'text' in item);
  const {kind, text} = item;
  check(typeof text === 'string' && text.trim() && Buffer.byteLength(text) <= 64 * 1024);
  check(!/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(text.replace(/[\n\t]/g, '')));
  switch (kind) {
    case 'USER.md':
    case 'MEMORY.md':
      fields(item, ['kind', 'text']);
      return {key: kind, text, role: null};
    case 'message': {
      fields(item, ['kind', 'session', 'position', 'role', 'text']);
      const {session, position, role} = item;
      slug(session);
      check(typeof position === 'number' && Number.isSafeInteger(position) && position > 0);
      check(role === 'user' || role === 'assistant');
      return {key: 'message:' + session + ':' + position, text, role};
    }
    case 'skill': {
      fields(item, ['kind', 'name', 'text']);
      slug(item.name);
      const header = /^---\nname: ([a-z0-9-]+)\ndescription: ([^\n]+)\n---\n([\s\S]+)$/.exec(text);
      check(header && header[1] === item.name && header[2].trim() && header[3].trim());
      return {key: 'skill:' + item.name, text, role: null};
    }
    default: throw new Error('Неизвестный тип записи');
  }
}

export function parseHermesPackage(raw: unknown) {
  check(typeof raw === 'string' && Buffer.byteLength(raw) <= maxBytes, 'Превышен размер пакета');
  let data: unknown;
  try { data = JSON.parse(raw); }
  catch { throw new Error('Некорректный JSON пакета Hermes'); }
  fields(data, ['format','items']);
  check((data.format === 'hermes-synthetic-v1' || data.format === 'hermes-archive-v1') && Array.isArray(data.items));
  check(data.items.length > 0 && data.items.length <= maxItems);
  const records = data.items.map(parseItem);
  check(new Set(records.map(r => r.key)).size === records.length, 'Повтор ключа в пакете');
  return records;
}

type Item = ReturnType<typeof parseItem>;
type Batch = {id:string; created:number; digest:string; payload:string};
type Entry = Item;
type Preview = {items:(Entry & {duplicate:boolean})[]; digest:string};
type Response = {batches:{id:string; digest:string; created:number; count:number; items:Entry[]}[]; preview?:Preview};

const maxArchiveBytes = 2 * 1024 * 1024;
const maxBatches = 128;
const maxRecords = 1024;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const conflict = 'Архив Hermes изменён или повреждён';
const full = 'Превышен размер архива Hermes';

function screen(item: Item) {
  const value = (item.key + '\n' + item.text).normalize('NFKC').replaceAll(/\p{Cf}/gu, '');
  const assignment = /(?:password|passwd|pwd|пароль(?:\s+(?:от|для|к|на)\s+[^\n:=]{1,80})?|секрет|токен(?: доступа)?|api[ _-]?key|ключ api|ключ доступа|token|secret|authorization|cookie|credentials?|private[ _-]?key|access[ _-]?key(?:[ _-]?id)?)["']?\s*[:=]/iu;
  const credential = /\bbearer\s+\S+|(?:glpat-|gloas-|glrt-|gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA|AIza)[\w-]{8,}|-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----|:\/\/[^\s/@:]*:[^\s/@]+@|\beyJ[\w-]+\.[\w-]+\.[\w-]+/iu;
  check(!assignment.test(value) && !credential.test(value), 'В пакете Hermes обнаружен возможный секрет');
}

function openArchive(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hermes_batches (
      id TEXT PRIMARY KEY, created INTEGER NOT NULL, digest TEXT NOT NULL, payload TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS hermes_state (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision TEXT NOT NULL, checksum TEXT NOT NULL
    ) STRICT;
  `);
  const state = db.query('SELECT revision, checksum FROM hermes_state WHERE singleton=1').get() as
    {revision:string; checksum:string} | null;
  if (state) return state;
  check(!db.query('SELECT 1 FROM hermes_batches LIMIT 1').get(), conflict);
  const revision = randomUUID();
  const checksum = hash([revision, []]);
  db.query('INSERT INTO hermes_state VALUES(1,?,?)').run(revision, checksum);
  return {revision, checksum};
}

function readArchive(db: Database) {
  const {revision, checksum} = openArchive(db);
  const size = db.query('SELECT count(*) AS n, sum(length(CAST(payload AS BLOB))) AS bytes FROM hermes_batches').get() as
    {n:number; bytes:number|null};
  check(size.n <= maxBatches && (size.bytes ?? 0) <= maxArchiveBytes, full);
  const rows = db.query('SELECT id, created, digest, payload FROM hermes_batches ORDER BY rowid DESC').all() as Batch[];
  const digests = rows.map(r => r.digest);
  check(hash([revision, digests]) === checksum, conflict);
  const byKey = new Map<string, Item>();
  const batches = rows.map(({id, created, digest, payload}) => {
    check(hash([id, created, payload]) === digest, conflict);
    const records: Item[] = JSON.parse(payload);
    const items = records.map(record => {
      check(!byKey.has(record.key), conflict);
      screen(record);
      byKey.set(record.key, record);
      return record;
    });
    return {id, created, digest, count:items.length, items};
  });
  check(byKey.size <= maxRecords, full);
  return {revision, byKey, batches, digests};
}

function publish(db: Database, digests: string[]): Response {
  const revision = randomUUID();
  const checksum = hash([revision, digests]);
  check(db.query('UPDATE hermes_state SET revision=?, checksum=? WHERE singleton=1')
    .run(revision, checksum).changes === 1, conflict);
  const stored = readArchive(db);
  check(stored.revision === revision && hash([revision, stored.digests]) === checksum, conflict);
  return {batches:stored.batches};
}

export function hermesImport(db: Database, request: unknown): Response {
  check(request && typeof request === 'object' && !Array.isArray(request), 'Некорректный запрос Hermes');
  const {action, id, digest, source, selected = []} = request as Record<string, unknown>;
  check(action === 'list' || action === 'preview' || action === 'apply' || action === 'rollback', 'Неизвестное действие Hermes');
  let records: Item[] = [];
  if (action === 'preview' || action === 'apply') {
    check(typeof source === 'string');
    records = parseHermesPackage(source);
    records.forEach(screen);
    // JSON.parse оставляет только последнее значение повторного поля.
    const repeated = db.query(`SELECT 1 FROM json_tree(?) WHERE typeof(key)='text'
      GROUP BY parent, key HAVING count(*) > 1 LIMIT 1`).get(source);
    check(!repeated, 'Повтор поля JSON');
  }
  check(Array.isArray(selected) && selected.length <= records.length, 'Некорректный выбор');
  const indices = new Set<number>();
  for (const index of selected) {
    check(Number.isSafeInteger(index) && index >= 0 && index < records.length && !indices.has(index), 'Некорректный индекс');
    indices.add(index);
  }

  return db.transaction((): Response => {
    const {revision, byKey, batches, digests} = readArchive(db);
    if (action === 'list') return {batches};
    if (action === 'rollback') {
      const batch = batches.find(b => b.id === id);
      check(batch && batch.digest === digest, 'Конфликт при откате Hermes');
      check(db.query('DELETE FROM hermes_batches WHERE id=? AND digest=?').run(batch.id, batch.digest).changes === 1, conflict);
      return publish(db, digests.filter(d => d !== batch.digest));
    }

    const fresh: Item[] = [];
    const items = records.map(({key,text,role}, index) => {
      const current = byKey.get(key);
      const duplicate = current?.text === text && current.role === role;
      if (indices.has(index)) {
        check(!current || duplicate, 'Конфликт с записью архива Hermes');
        if (!duplicate) fresh.push(records[index]);
      }
      return {key, text, role, duplicate};
    });
    const approval = hash([revision, source, [...indices].sort((a,b) => a-b)]);
    if (action === 'preview') return {batches, preview:{items, digest:approval}};
    check(indices.size && digest === approval, 'Подтвердите актуальное превью Hermes');
    if (!fresh.length) return {batches};
    const batch = randomUUID(), created = Date.now(), payload = JSON.stringify(fresh);
    const receipt = hash([batch, created, payload]);
    check(db.query('INSERT INTO hermes_batches(id,created,digest,payload) VALUES(?,?,?,?)')
      .run(batch, created, receipt, payload).changes === 1, conflict);
    return publish(db, [receipt, ...digests]);
  }).immediate();
}
