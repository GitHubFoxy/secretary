import type { Database } from 'bun:sqlite';

const day = 86400000;
const hash = (value: unknown) => new Bun.CryptoHasher('sha256').update(JSON.stringify(value)).digest('hex');
const classes = ['Сортировка', 'Статистика'] as const;
export type Kind = (typeof classes)[number];
const rules = {
  Сортировка: ['по возрастанию', 'по убыванию'],
  Статистика: ['медиану', 'среднее', 'сумму'],
};
type Rule = { method: string; unique: boolean; count: boolean };
type Prediction = { rule: Rule; result: string };
type Evidence = { request: string; digest: string; cursor: number; at: number };
type Candidate = { rule: Rule; hash: string; base: string; evidence: Evidence[] };
type Version = Candidate & { id: number; at: number; parent: number };
type Skill = {
  versions: Version[];
  active: number;
  locked: boolean;
  pinned: boolean;
  archived: boolean;
  rejected: string[];
  first?: Candidate;
  pending?: Candidate;
  uses: number;
  last?: number;
};
type State = {
  enabled: boolean;
  revision: number;
  catalog: Record<Kind, Skill>;
  previous?: Evidence & { kind: Kind; applied: number; predictions: Prediction[] };
};
export type LocalTurn = {
  kind: Kind;
  answer: string;
  digest: string;
  applied: number;
  correction?: Rule;
  explicit?: boolean;
  predictions?: Prediction[];
  source?: Evidence;
  revision: number;
  requestId: string;
};
function empty(): Skill {
  return { versions: [], active: 0, locked: false, pinned: false, archived: false, rejected: [], uses: 0 };
}

function document(kind: Kind, rule: Rule) {
  if (!rules[kind].includes(rule.method) || typeof rule.unique !== 'boolean' || typeof rule.count !== 'boolean')
    throw Error('Повреждена процедура');
  const step = kind === 'Сортировка' ? 'Отсортируй числа ' : 'Вычисли ';
  return {
    'SKILL.md': [
      '---',
      'name: ' + (kind === 'Статистика' ? 'managed-statistics' : 'managed-sort'),
      'description: ' + kind + ' для числовых рядов',
      '---',
      '# ' + kind,
      'Применяй только к списку целых чисел. Проверь каждое значение до обработки.',
      rule.unique
        ? 'Убери повторы до расчёта, чтобы каждое значение имело одинаковый вес.'
        : 'Сохрани повторы, чтобы учесть частоту.',
      step + rule.method + '. Сравнивай числа по значению, а не как строки.',
      'Сверь размер выборки с числом обработанных элементов.',
      ...(rule.count ? ['См. references/count.md'] : []),
    ].join('\n'),
    ...(rule.count ? { 'references/count.md': 'Укажи размер выборки после обработки повторов.' } : {}),
  };
}

// Closed operations only. No path, expression or instruction comes from the example.
function execute(kind: Kind, input: number[], rule?: Rule) {
  const values = rule?.unique ? [...new Set(input)] : [...input];
  const n = values.length;
  values.sort((a, b) => a - b);
  const sum = values.reduce((a, b) => a + b, 0);
  const method = rule?.method ?? rules[kind][0];
  const value =
    kind === 'Сортировка'
      ? (method === 'по убыванию' ? values.reverse() : values).join(', ')
      : method === 'сумму'
        ? sum
        : method === 'среднее'
          ? sum / n
          : (values[Math.floor(n / 2)] + values[Math.floor((n - 1) / 2)]) / 2;
  return String(value) + (rule?.count ? '\nКоличество: ' + n : '');
}

// Compare possible procedures by their outputs. Never persist the input or the expected answer.
function predict(kind: Kind, numbers: number[]) {
  const predictions: Prediction[] = [];
  for (const method of rules[kind])
    for (const unique of [true, false])
      for (const count of [true, false]) {
        const rule = { method, unique, count };
        predictions.push({ rule, result: hash(execute(kind, numbers, rule)) });
      }
  return predictions;
}

function active(skill: Skill) {
  const version = skill.versions.find((v) => v.id === skill.active);
  if (skill.active && !version) throw Error('Версия недоступна');
  return version;
}

export class Evolution {
  constructor(private db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS procedure_log (
      revision INTEGER PRIMARY KEY, at INTEGER NOT NULL, action TEXT NOT NULL,
      before_hash TEXT NOT NULL, after_hash TEXT NOT NULL, decision TEXT UNIQUE
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS procedure_state (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), snapshot TEXT NOT NULL
    )`);
    db.run('CREATE TABLE IF NOT EXISTS procedure_blobs (hash TEXT PRIMARY KEY, files TEXT NOT NULL)');
    const initial: State = { enabled: false, revision: 0, catalog: { Сортировка: empty(), Статистика: empty() } };
    db.transaction(() => {
      if (db.query('SELECT 1 FROM procedure_log LIMIT 1').get()) return;
      db.run("INSERT INTO procedure_log VALUES(0,?,'init','',?,NULL)", [Date.now(), hash(initial)]);
      db.run('INSERT INTO procedure_state VALUES(1,?)', [JSON.stringify(initial)]);
    }).immediate();
  }

  private read(): State {
    const row = this.db
      .query(
        `SELECT revision,after_hash,snapshot FROM procedure_log CROSS JOIN procedure_state
      ORDER BY revision DESC LIMIT 1`,
      )
      .get() as { revision: number; after_hash: string; snapshot: string };
    const state: State = JSON.parse(row.snapshot);
    if (state.revision !== row.revision || hash(state) !== row.after_hash) throw Error('Повреждён журнал навыков');
    return state;
  }

  private files(kind: Kind, v: Candidate) {
    const row = this.db.query('SELECT files FROM procedure_blobs WHERE hash=?').get(v.hash) as { files: string } | null;
    const files = document(kind, v.rule);
    if (!row || row.files !== JSON.stringify(files) || hash(files) !== v.hash) throw Error('Версия повреждена');
    return files;
  }

  private save(state: State, action: string, now: number, decision: string | null = null) {
    this.db
      .transaction(() => {
        const before = this.read();
        if (state.revision !== before.revision) throw Error('Обновите список навыков');
        for (const kind of classes) {
          const p = state.catalog[kind].pending;
          if (p && !before.catalog[kind].pending) {
            this.db.run('INSERT OR IGNORE INTO procedure_blobs VALUES(?,?)', [
              p.hash,
              JSON.stringify(document(kind, p.rule)),
            ]);
            this.files(kind, p);
          }
        }
        this.db.run('INSERT INTO procedure_log VALUES(?,?,?,?,?,?)', [
          ++state.revision,
          now,
          action,
          hash(before),
          hash(state),
          decision,
        ]);
        this.db.run('UPDATE procedure_state SET snapshot=?', [JSON.stringify(state)]);
      })
      .immediate();
  }

  view(now = Date.now()) {
    const state = this.read();
    return {
      enabled: state.enabled,
      revision: state.revision,
      skills: classes.map((kind) => {
        const s = state.catalog[kind];
        const render = (v: Candidate) => ({
          hash: v.hash,
          files: this.files(kind, v),
          examples: v.evidence.map((e) => e.cursor),
          preview: execute(kind, [3, 10, 3], v.rule),
        });
        return {
          kind,
          active: s.active,
          locked: s.locked,
          pinned: s.pinned,
          archived: s.archived,
          blocked: s.rejected.length,
          uses: s.uses,
          last: s.last,
          stale: !!s.active && !s.archived && now - (s.last ?? active(s)!.at) >= 90 * day,
          signals: s.first && now - s.first.evidence[0].at <= 30 * day ? 1 : 0,
          pending: s.pending && render(s.pending),
          versions: s.versions.map((v) => ({ ...render(v), id: v.id, at: v.at, parent: v.parent })),
        };
      }),
    };
  }

  invalidate() {
    const state = this.read();
    if (!state.previous && !classes.some((k) => state.catalog[k].first || state.catalog[k].pending)) return;
    delete state.previous;
    for (const kind of classes) {
      delete state.catalog[kind].first;
      delete state.catalog[kind].pending;
    }
    this.save(state, 'reset', Date.now());
  }

  decide(action: string, kind: Kind, version: number, revision: number, now = Date.now()) {
    const state = this.read();
    const decision = hash([action, kind, version, revision]);
    if (this.db.query('SELECT 1 FROM procedure_log WHERE decision=?').get(decision)) return;
    if (revision !== state.revision) throw Error('Обновите список навыков');
    if (action === 'enable' || action === 'disable') {
      state.enabled = action === 'enable';
      delete state.previous;
      for (const k of classes) delete state.catalog[k].first;
      this.save(state, action, now, decision);
      return;
    }
    if (!state.enabled || !classes.includes(kind)) throw Error('Навык недоступен');
    const s = state.catalog[kind];
    const p = s.pending;
    if (action === 'unlock') s.locked = false;
    else if (s.locked) throw Error('Навык защищён');
    else if (action === 'lock') s.locked = true;
    else if (action === 'pin' || action === 'unpin') s.pinned = action === 'pin';
    else if (action === 'unblock') s.rejected = [];
    else if (action === 'reject' && p) {
      s.rejected.push(p.hash);
      delete s.pending;
    } else {
      if (s.pinned) throw Error('Навык закреплён');
      if (
        action === 'approve' &&
        p &&
        !s.archived &&
        p.base === (active(s)?.hash ?? '') &&
        p.hash === hash(document(kind, p.rule))
      ) {
        this.files(kind, p);
        const parent = s.active;
        s.active = s.versions.length + 1;
        s.versions.push({ ...p, id: s.active, at: now, parent });
      } else if (action === 'restore' && s.versions.some((v) => v.id === version)) {
        s.active = version;
        const v = active(s)!;
        this.files(kind, v);
        s.archived = false;
      } else if (action === 'archive' && s.active) s.archived = true;
      else throw Error('Решение недоступно');
      delete s.pending;
      delete s.first;
      delete s.last;
    }
    delete state.previous;
    this.save(state, action + ' ' + kind, now, decision);
  }

  begin(input?: { requestId: string; text: string }, now = Date.now()): LocalTurn | undefined {
    const state = this.read();
    if (!state.enabled) return;
    const prev = state.previous;
    if (prev) {
      delete state.previous;
      this.save(state, 'consume', now);
    }
    if (!input || input.text.length > 300) return;
    const { requestId, text } = input;
    const task = /^(Сортировка|Статистика): (-?\d{1,6}(?:, -?\d{1,6}){1,49})$/u.exec(text);
    const revision = state.revision;
    if (task) {
      const kind = task[1] as Kind;
      const s = state.catalog[kind];
      if (s.archived) return;
      const version = active(s);
      if (version) this.files(kind, version);
      const numbers = task[2].split(', ').map(Number);
      const digest = hash([kind, [...numbers].sort((a, b) => a - b)]);
      return {
        kind,
        revision,
        requestId,
        digest,
        applied: s.active,
        predictions: predict(kind, numbers),
        answer: execute(kind, numbers, version?.rule),
      };
    }
    if (!prev || now < prev.at || now - prev.at > 1800000 || prev.request === hash(requestId)) return;
    const { kind, digest, applied } = prev;
    const s = state.catalog[kind];
    if (s.locked || s.pinned || s.archived || s.pending) return;
    const match =
      /^(Исправь|Подтверждаю|Сохрани как навык): ([а-яё ]+), (с повторами|без повторов)(, укажи количество)?$/u.exec(
        text,
      );
    let correction: Rule;
    if (match && rules[kind].includes(match[2])) {
      correction = { method: match[2], unique: match[3] === 'без повторов', count: !!match[4] };
      if (
        match[1] === 'Подтверждаю' &&
        hash(correction) !== hash(active(s)?.rule ?? { method: rules[kind][0], unique: false, count: false })
      )
        return;
    } else if (text.startsWith('Правильно: ')) {
      const expected = hash(text.slice('Правильно: '.length));
      const candidates = prev.predictions.filter((p) => p.result === expected);
      if (candidates.length !== 1)
        return {
          kind,
          revision,
          requestId,
          digest,
          applied,
          answer: 'По примеру нельзя однозначно определить процедуру. Задайте правило явно после новой задачи.',
        };
      correction = candidates[0].rule;
    } else return;
    const source = { request: prev.request, digest, cursor: prev.cursor, at: prev.at };
    return {
      kind,
      revision,
      requestId,
      digest,
      applied,
      correction,
      source,
      explicit: match?.[1] === 'Сохрани как навык',
      answer: 'Поправка проверена. Статус обучения — в разделе «Память».',
    };
  }

  finish(turn: LocalTurn, cursor: number, now = Date.now()) {
    const state = this.read();
    if (!state.enabled || turn.revision !== state.revision) return;
    const { kind, correction, source, digest, applied } = turn;
    const s = state.catalog[kind];
    if (!correction || !source) {
      if (!turn.predictions) return;
      state.previous = {
        kind,
        digest,
        applied,
        predictions: turn.predictions,
        request: hash(turn.requestId),
        cursor,
        at: now,
      };
      if (applied) {
        s.uses++;
        s.last = now;
      }
      this.save(state, 'execute ' + kind, now);
      return;
    }
    if (s.versions.some((v) => v.evidence.some((e) => e.digest === digest || e.request === source.request))) return;
    const current = active(s);
    if (current) this.files(kind, current);
    const base = current?.hash ?? '';
    const target = hash(document(kind, correction));
    if (target === base || s.rejected.includes(target)) {
      delete s.first;
    } else {
      const first = s.first;
      const evidence = first?.evidence[0];
      if (first && evidence && now - evidence.at <= 30 * day && now >= evidence.at) {
        if (evidence.digest === digest || evidence.request === source.request) return;
        if (first.hash === target && first.base === base) {
          s.pending = { ...first, evidence: [evidence, source] };
          delete s.first;
        }
      }
      if (!s.pending) {
        const candidate = { rule: correction, hash: target, base, evidence: [source] };
        if (turn.explicit) {
          s.pending = candidate;
          delete s.first;
        } else s.first = candidate;
      }
    }
    this.save(state, 'review ' + kind, now);
  }
}
