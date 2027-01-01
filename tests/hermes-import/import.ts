import { parseHermesPackage as parse } from '../../server/hermes-import';
export { maxBytes } from '../../server/hermes-import';
import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';

const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
function check(condition: unknown, message = 'Некорректная синтетическая фикстура'): asserts condition {
  if (!condition) throw new Error(message);
}

type Row = ReturnType<typeof parse>[number] & {batch: string, id: number};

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
