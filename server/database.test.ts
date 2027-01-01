import { expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateDatabase, openDatabase, recall, writeEvent } from './database';
import { prepareSearch } from './search';

test('переносит историю из WAL и не заменяет существующую базу', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-copy-'));
  try {
    const source = join(dir, 'old.sqlite');
    const destination = join(dir, 'new.sqlite');
    const old = new Database(source);
    old.run('PRAGMA journal_mode = WAL');
    old.run('CREATE TABLE history (message TEXT)');
    old.run("INSERT INTO history VALUES ('сохранено')");
    migrateDatabase(source, destination);
    old.run("INSERT INTO history VALUES ('позже')");
    migrateDatabase(source, destination);
    const copy = new Database(destination);
    expect(copy.query('SELECT message FROM history').all()).toEqual([{ message: 'сохранено' }]);
    copy.close();
    old.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('обновляет старую базу без потери данных и повторно открывает её', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-migration-'));
  const path = join(dir, 'secretary.sqlite');
  try {
    const old = new Database(path);
    old.run("CREATE TABLE sessions (id INTEGER PRIMARY KEY, parent_id INTEGER, harness TEXT NOT NULL, model TEXT NOT NULL, folder TEXT NOT NULL, harness_session_id TEXT, status TEXT NOT NULL)");
    old.run("INSERT INTO sessions VALUES (1, NULL, 'claude', 'opus', '/tmp', NULL, 'idle')");
    old.run("INSERT INTO sessions VALUES (42, 1, 'claude', 'opus', '/tmp/work', 'resume', 'idle')");
    old.run("CREATE TABLE message_receipts (id TEXT PRIMARY KEY, session_id INTEGER NOT NULL, digest TEXT NOT NULL)");
    old.run("INSERT INTO message_receipts VALUES ('old', 1, 'digest')");
    old.close();
    for (let i = 0; i < 2; i++) {
      const db = openDatabase(path);
      expect(db.query('SELECT model, hidden, node_id FROM sessions WHERE id = 1').get()).toEqual({ model: 'opus', hidden: 0, node_id: null });
      expect(db.query('SELECT * FROM message_receipts').all()).toEqual([{ id: 'old', session_id: 1, digest: 'digest', pending_id: null }]);
      if (i === 0) {
        expect(db.query('SELECT parent_id,harness_session_id FROM sessions WHERE id=42').get()).toEqual({parent_id:1,harness_session_id:'resume'});
        db.run("INSERT INTO chat_threads VALUES(42,1,'private'),(42,0,'delegated')");
        db.run('DELETE FROM sessions WHERE id=42');
        expect(db.query('SELECT * FROM chat_threads WHERE session_id=42').all()).toEqual([]);
      } else {
        const result = db.run("INSERT INTO sessions (harness,model,folder,status) VALUES ('claude','opus','/tmp','idle')");
        expect(Number(result.lastInsertRowid)).toBeGreaterThan(42);
      }
      db.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('индексирует старые и новые сообщения, исключая инструменты', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-search-'));
  const path = join(dir, 'db');
  try {
    let db = openDatabase(path);
    db.query('INSERT INTO events VALUES (?, ?, ?)').run(1, JSON.stringify({ type: 'user', message: { content: 'Старая договорённость' } }), '2026-01-01');
    writeEvent(db, 1, { type: 'result', result: 'Новая встреча' });
    writeEvent(db, 1, { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'секрет' } }] } });
    db.close();
    db = openDatabase(path);
    expect(recall(db, 1, 'договорённость')[0]).toMatchObject({ text: 'Старая договорённость', time: '2026-01-01' });
    expect(recall(db, 1, 'встреча').length).toBe(1);
    expect(recall(db, 1, 'секрет')).toEqual([]);
    db.close();
    db = openDatabase(path);
    expect(recall(db, 1, 'договорённость').length).toBe(1);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

 test('открытие базы удаляет мёртвые разовые расписания', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-dead-schedules-'));
  const path = join(dir, 'db');
  try {
    let db = openDatabase(path);
    db.query('INSERT INTO schedules (session_id, text, cron, next_run) VALUES (1, ?, NULL, NULL)').run('мёртвое');
    db.query('INSERT INTO schedules (session_id, text, cron, next_run) VALUES (1, ?, NULL, ?)').run('живое', Date.now() + 60000);
    db.close();
    db = openDatabase(path);
    expect(db.query('SELECT text FROM schedules ORDER BY text').all()).toEqual([{ text: 'живое' }]);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('читатель с открытой транзакцией не блокирует запись события', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-wal-'));
  const path = join(dir, 'db');
  try {
    const db = openDatabase(path);
    const reader = new Database(path, { readonly: true });
    reader.run('BEGIN');
    reader.query('SELECT * FROM events').all();
    writeEvent(db, 1, { type: 'result', result: 'готово' });
    reader.run('COMMIT');
    expect(reader.query('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 1 });
    reader.close(); db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test('при запуске поиск восстанавливает пропуски без выгрузки всей истории или индекса', () => {
  const db = openDatabase(':memory:');
  try {
    for (let i = 0; i < 10; i++) writeEvent(db, 1, { type: 'result', result: 'факт ' + i });
    db.run('DELETE FROM message_search WHERE rowid IN (1, 5, 10)');
    // Bun installs all() on each statement, not on Statement.prototype.
    const guards = (['query', 'prepare'] as const).map(method => {
      const prepare = db[method].bind(db);
      return spyOn(db, method).mockImplementation(sql => {
        const statement = prepare(sql);
        if (/\b(events|message_search)\b/i.test(sql) && !/\bLIMIT\b/i.test(sql)) {
          statement.all = () => { throw Error('Неограниченная выборка: ' + sql); };
        }
        return statement;
      });
    });
    try { prepareSearch(db); }
    finally { for (const guard of guards) guard.mockRestore(); }
    expect(recall(db, 1, 'факт')).toHaveLength(10);
  } finally { db.close(); }
});

test('поисковый индекс перестраивается при смене версии проекции и сохраняет новые записи', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-search-version-'));
  const path = join(dir, 'db');
  try {
    let db = openDatabase(path);
    writeEvent(db, 1, {type:'result', result:'сохранённое сообщение'});
    db.run('DELETE FROM message_search');
    db.run('UPDATE search_projection SET version = 0');
    db.close();
    db = openDatabase(path);
    expect(recall(db, 1, 'сохранённое')).toHaveLength(1);
    writeEvent(db, 1, {type:'result', result:'новое сообщение'});
    expect(recall(db, 1, 'новое')).toHaveLength(1);
    db.close();
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('удаление всех событий очищает поиск и не освобождает rowid', () => {
  const db = openDatabase(':memory:');
  try {
    const id = writeEvent(db, 2, {type:'result', result:'удалённый факт'});
    expect(recall(db, 2, 'удалённый')).toHaveLength(1);
    db.query('DELETE FROM events WHERE session_id = ?').run(2);
    expect(recall(db, 2, 'удалённый')).toEqual([]);
    expect(writeEvent(db, 2, {type:'result', result:'новый факт'})).toBeGreaterThan(id);
    expect(recall(db, 2, 'новый')).toHaveLength(1);
    expect(recall(db, 2, 'удалённый')).toEqual([]);
  } finally { db.close(); }
});

test('миграция версии 1 удаляет устаревшие записи поиска с повторно использованным rowid', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-search-stale-'));
  const path = join(dir, 'db');
  try {
    let db = openDatabase(path);
    const id = writeEvent(db, 2, {type:'result', result:'актуальный факт'});
    db.run('DELETE FROM message_search');
    db.query('INSERT INTO message_search VALUES (?, ?, ?, ?)').run('удалённый факт', 2, '2026-01-01', id);
    db.run('UPDATE search_projection SET version = 1');
    db.close();
    db = openDatabase(path);
    expect(recall(db, 2, 'удалённый')).toEqual([]);
    expect(recall(db, 2, 'актуальный')).toHaveLength(1);
    db.close();
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('миграция версии 2 связывает FTS rowid с исходными событиями', () => {
  const db = openDatabase(':memory:');
  try {
    writeEvent(db, 2, {type:'tool_use', name:'Bash'});
    const id = writeEvent(db, 2, {type:'result', result:'сохранённый факт'});
    db.run('DROP TRIGGER events_search_delete');
    db.run('DELETE FROM message_search');
    db.query('INSERT INTO message_search(rowid,text,session_id,time,event_id) VALUES (99,?,2,?,?)').run('сохранённый факт','2026-01-01',id);
    db.run('UPDATE search_projection SET version = 2');
    prepareSearch(db);
    expect(db.query('SELECT rowid, event_id FROM message_search').all()).toEqual([{rowid:id,event_id:id}]);
    db.query('DELETE FROM events WHERE rowid = ?').run(id);
    expect(recall(db, 2, 'сохранённый')).toEqual([]);
  } finally { db.close(); }
});

test('после удаления конца старой истории и перезапуска rowid растёт между сессиями', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-event-id-'));
  const path = join(dir, 'db');
  try {
    const old = new Database(path);
    old.run('CREATE TABLE events (session_id INTEGER NOT NULL, json TEXT NOT NULL, time TEXT NOT NULL)');
    old.run(`INSERT INTO events(rowid, session_id, json, time) VALUES
      (7, 1, '{"type":"result","result":"архив"}', ''),
      (42, 2, '{}', ''), (43, 2, '{}', '')`);
    old.close();
    let db = openDatabase(path);
    db.run('DELETE FROM events WHERE session_id = 2');
    db.close();
    db = openDatabase(path);
    try {
      expect(db.query('SELECT rowid FROM events').all()).toEqual([{ rowid: 7 }]);
      expect(recall(db, 1, 'архив')).toHaveLength(1);
      expect(writeEvent(db, 3, { type: 'status' })).toBeGreaterThan(43);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('старые активные ходы и расписания не получают маршрут в Secretary при обновлении', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-upgrade-'));
  try {
    const path = join(dir, 'old.sqlite');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE active_turns (session_id INTEGER PRIMARY KEY);
      INSERT INTO active_turns VALUES (2);
      CREATE TABLE schedules (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL,
        text TEXT NOT NULL, cron TEXT, next_run INTEGER, last_run INTEGER);
      INSERT INTO schedules VALUES (1, 2, 'личное', NULL, 123, NULL);
    `);
    old.close();
    const db = openDatabase(path);
    expect(db.query('SELECT session_id, delegated FROM active_turns').values()).toEqual([[2, 0]]);
    expect(db.query('SELECT text, next_run, delegated FROM schedules').values()).toEqual([['личное', 123, 0]]);
    db.close();
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('база Host и файлы WAL доступны только владельцу и после повторного открытия', () => {
  if (process.platform === 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'secretary-mode-'));
  const path = join(dir, 'host.sqlite');
  try {
    for (let i = 0; i < 2; i++) {
      const db = openDatabase(path);
      try {
        for (const suffix of ['', '-wal', '-shm'])
          expect(statSync(path + suffix).mode & 0o777).toBe(0o600);
      } finally { db.close(); }
      chmodSync(path, 0o644);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ссылка вместо WAL не меняет права чужого файла', () => {
  if (process.platform === 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'secretary-link-'));
  const path = join(dir, 'host.sqlite');
  const manual = join(dir, 'SKILL.md');
  try {
    writeFileSync(path, '');
    writeFileSync(manual, 'manual');
    symlinkSync(manual, path + '-wal');
    chmodSync(manual, 0o644);
    expect(() => openDatabase(path)).toThrow();
    expect(statSync(manual).mode & 0o777).toBe(0o644);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
