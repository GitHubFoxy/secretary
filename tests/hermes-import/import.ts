import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';

const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const maxItems = 128;
export const maxBytes = 512 * 1024;

function check(condition: unknown, message = 'Некорректная синтетическая фикстура'): asserts condition {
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

function parse(raw: string) {
  check(typeof raw === 'string' && Buffer.byteLength(raw) <= maxBytes, 'Превышен размер пакета');
  const data: unknown = JSON.parse(raw);
  fields(data, ['format','items']);
  check(data.format === 'hermes-synthetic-v1' && Array.isArray(data.items));
  check(data.items.length > 0 && data.items.length <= maxItems);
  const records = data.items.map(parseItem);
  check(new Set(records.map(r => r.key)).size === records.length, 'Повтор ключа в пакете');
  return records;
}

type Row = ReturnType<typeof parseItem> & {batch: string, id: number};

export class FixtureImport {
  readonly db = new Database(':memory:');

  constructor() {
    this.db.exec(`
      CREATE TABLE revision (number INTEGER NOT NULL) STRICT;
      INSERT INTO revision VALUES (0);
      CREATE TABLE archive (
        id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE NOT NULL,
        text TEXT NOT NULL, role TEXT, batch TEXT NOT NULL
      ) STRICT;
      CREATE TABLE receipts (batch TEXT PRIMARY KEY, checksum TEXT NOT NULL) STRICT;
    `);
  }

  private batchRows(batch: string) {
    return this.db.query('SELECT * FROM archive WHERE batch = ? ORDER BY id').all(batch) as Row[];
  }

  preview(raw: string, selected: string[] = []) {
    const records = parse(raw);
    check(Array.isArray(selected) && selected.length <= records.length);
    const keys = new Set(selected);
    check(keys.size === selected.length && selected.every(key => records.some(r => r.key === key)), 'Проверьте выбор');
    const lookup = this.db.query('SELECT * FROM archive WHERE key = ?');
    const items = records.map(record => {
      const current = lookup.get(record.key) as Row | null;
      const status = !current ? 'new' :
        current.text === record.text && current.role === record.role ? 'duplicate' : 'conflict';
      return {...record, selected: keys.has(record.key), status, current};
    });
    const revision = this.db.query('SELECT number FROM revision').get();
    return {items, fingerprint: digest([revision, items])};
  }

  apply(raw: string, selected: string[], approval: string) {
    return this.db.transaction(() => {
      const {items, fingerprint} = this.preview(raw, selected);
      check(selected.length && approval === fingerprint, 'Требуется согласование актуального превью');
      const chosen = items.filter(item => item.selected);
      check(!chosen.some(item => item.status === 'conflict'), 'Конфликт с архивом');
      const batch = randomUUID();
      const insert = this.db.query('INSERT INTO archive(key, text, role, batch) VALUES (?, ?, ?, ?)');
      const fresh = chosen.filter(item => item.status === 'new');
      if (!fresh.length) return {batch: null, inserted: 0, duplicates: chosen.length};
      for (const row of fresh) insert.run(row.key, row.text, row.role, batch);
      const stored = this.batchRows(batch);
      check(stored.length === fresh.length && stored.every((row, i) =>
        row.key === fresh[i].key && row.text === fresh[i].text && row.role === fresh[i].role
      ), 'Запись не прошла сверку');
      const receipt = this.db.query('INSERT INTO receipts VALUES (?, ?)').run(batch, digest(stored));
      check(receipt.changes === 1, 'Не удалось сохранить квитанцию');
      this.db.run('UPDATE revision SET number=number+1');
      return {batch, inserted: fresh.length, duplicates: chosen.length - fresh.length};
    })();
  }

  rollback(batch: string) {
    return this.db.transaction(() => {
      const receipt = this.db.query('SELECT checksum FROM receipts WHERE batch = ?').get(batch) as {checksum:string} | null;
      check(receipt, 'Нет активного импорта');
      const rows = this.batchRows(batch);
      check(digest(rows) === receipt.checksum, 'Конфликт при откате');
      const deleted = this.db.query('DELETE FROM archive WHERE batch = ?').run(batch);
      check(deleted.changes === rows.length && !this.batchRows(batch).length, 'Неполный откат');
      const closed = this.db.query('DELETE FROM receipts WHERE batch = ?').run(batch);
      check(closed.changes === 1, 'Не удалось завершить откат');
      this.db.run('UPDATE revision SET number=number+1');
      return rows.length;
    })();
  }
}
