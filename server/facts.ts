import type { Database } from 'bun:sqlite';

export type Fact = {
  key: string;
  value: string;
  version: number;
  source: string;
  updatedAt: string;
};

function validate(text: string, max: number, required = true) {
  if (typeof text !== 'string' || (required && !text.trim()) ||
      /[\p{Cc}\p{Cs}]/u.test(text) || [...text].length > max)
    throw new Error('Invalid fact text');
}

// Одинаково сокращаем частые русские окончания в индексе и запросе.
function terms(text: string) {
  const words = text.normalize('NFC').toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.map(word => {
    if (!/^[а-я]+$/.test(word)) return word;
    const stem = word.replace(/(?:иями|ями|ами|ого|его|ому|ему|ыми|ими|ая|яя|ое|ее|ые|ие|ый|ий|ой|ую|юю|ых|их|ым|им|ия|ию|ии|ья|ью|ов|ев|ей|ам|ям|ах|ях|ом|ем|[аеиоуыьяюй])$/, '');
    return stem.length >= 3 ? stem : word;
  });
}

const fields = 'key, value, version, source, updatedAt';

export class Facts {
  constructor(private db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS facts (
      version INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
      source TEXT NOT NULL, updatedAt TEXT NOT NULL,
      UNIQUE(scope, key)
    )`);
    db.run('CREATE VIRTUAL TABLE IF NOT EXISTS fact_search USING fts5(topic, body)');
    db.run(`CREATE TRIGGER IF NOT EXISTS facts_delete AFTER DELETE ON facts BEGIN
      DELETE FROM fact_search WHERE rowid = OLD.version;
    END`);
  }

  list(scope: string): Fact[] {
    return this.db.query(`SELECT ${fields} FROM facts WHERE scope = ? ORDER BY version DESC`).all(scope) as Fact[];
  }

  search(scope: string, query: string, limit = 5): Fact[] {
    const tokens = terms(query.slice(0, 2048)).slice(0, 100);
    const words = [...new Set(tokens)];
    if (!words.length || !Number.isSafeInteger(limit) || limit <= 0) return [];
    const match = words.map(word => `"${word}"`).join(' OR ');
    // CROSS JOIN заставляет SQLite сначала найти совпадения FTS, иначе MATCH повторяется для каждого факта.
    return this.db.query(`SELECT ${fields} FROM fact_search CROSS JOIN facts ON version = fact_search.rowid
      WHERE fact_search MATCH ? AND scope = ?
      ORDER BY (fact_search.topic = ?) DESC, bm25(fact_search, 5, 1), version DESC LIMIT ?`).all(match, scope, tokens.join(' '), limit) as Fact[];
  }

  save(scope: string, input: Omit<Fact, 'updatedAt'>): Fact {
    const { key, value, version, source } = input;
    validate(key, 60);
    validate(value, 300);
    validate(source, 150, false);
    // Catch common pasted credentials. Ordinary preferences may mention password managers.
    const normalized = (key + ': ' + value).normalize('NFKC').replaceAll(/\p{Cf}/gu, '');
    if (/(?:^|[^\p{L}\p{N}])(?:password|пароль|api[ _-]?key|токен доступа|client[ _-]?secret)["']?\s*[:=]|[a-z][a-z0-9+.-]*:\/\/[^\s/@:]*:[^\s/@]+@|\bbearer\s+\S{8,}|(?:gh[pousr]_|github_pat_|sk-)[\w-]{16,}|-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/iu.test(normalized))
      throw Error('Похоже на секрет. Уберите его перед сохранением факта.');
    if (!Number.isSafeInteger(version) || version < 0) throw new Error('Invalid fact version');

    return this.db.transaction(() => {
      const current = this.db.query(`SELECT ${fields} FROM facts WHERE scope = ? AND key = ?`)
        .get(scope, key) as Fact | null;
      if (current && current.value === value && current.source === source) return current;
      if (current) this.forget(scope, key, version);
      else if (version !== 0) throw new Error('Fact version conflict');

      const fact = this.db.query(`INSERT INTO facts(scope, key, value, source, updatedAt)
        VALUES (?, ?, ?, ?, ?) RETURNING ${fields}`)
        .get(scope, key, value, source, new Date().toISOString()) as Fact;
      this.db.query('INSERT INTO fact_search(rowid, topic, body) VALUES (?, ?, ?)')
        .run(fact.version, terms(key).join(' '), terms(value).join(' '));
      return fact;
    }).immediate();
  }

  forget(scope: string, key: string, version: number): void {
    validate(key, 60);
    if (!Number.isSafeInteger(version) || version <= 0 ||
        !this.db.query('DELETE FROM facts WHERE scope = ? AND key = ? AND version = ?').run(scope, key, version).changes)
      throw new Error('Fact version conflict');
  }
}
