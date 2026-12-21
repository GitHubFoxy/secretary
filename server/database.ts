import { Database } from 'bun:sqlite';
import { indexEvent, prepareSearch } from './search';
export { recall } from './search';
import { existsSync, linkSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export function migrateDatabase(source: string, destination: string) {
  if (!existsSync(source) || existsSync(destination)) return;
  const temporary = `${destination}.${randomUUID()}`;
  const old = new Database(source, { readonly: true });
  try {
    if ((old.query('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check !== 'ok') throw new Error('Повреждена старая база данных');
    old.query('VACUUM INTO ?').run(temporary);
    linkSync(temporary, destination);
  } finally {
    old.close();
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

export function openDatabase(path: string) {
  const db = new Database(path, { create: true });
  db.run('PRAGMA busy_timeout = 5000');
  db.run('PRAGMA journal_mode = WAL');
  const addColumn = (table: string, definition: string) => {
    const name = definition.split(' ')[0];
    const columns = db.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!columns.some(column => column.name === name)) db.run(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  };
  db.run(`CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, parent_id INTEGER, harness TEXT NOT NULL, model TEXT NOT NULL,
    folder TEXT NOT NULL, harness_session_id TEXT, status TEXT NOT NULL
  )`);
  addColumn('sessions', 'branch TEXT');
  addColumn('sessions', 'name TEXT');
  addColumn('sessions', 'reasoning TEXT');
  addColumn('sessions', 'hidden INTEGER NOT NULL DEFAULT 0');
  addColumn('sessions', 'orphaned_worker INTEGER NOT NULL DEFAULT 0');
  // Existing IDs stay intact. Future deletes must never allow stale commands to address a new Session.
  const schema = db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get() as {sql: string};
  if (!/AUTOINCREMENT/i.test(schema.sql)) db.transaction(() => {
    db.run(`CREATE TABLE sessions_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT, parent_id INTEGER, harness TEXT NOT NULL, model TEXT NOT NULL,
      folder TEXT NOT NULL, harness_session_id TEXT, status TEXT NOT NULL, branch TEXT, name TEXT, reasoning TEXT,
      hidden INTEGER NOT NULL DEFAULT 0, orphaned_worker INTEGER NOT NULL DEFAULT 0
    )`);
    const columns = 'id, parent_id, harness, model, folder, harness_session_id, status, branch, name, reasoning, hidden, orphaned_worker';
    db.run(`INSERT INTO sessions_new (${columns}) SELECT ${columns} FROM sessions`);
    db.run('DROP TABLE sessions');
    db.run('ALTER TABLE sessions_new RENAME TO sessions');
  })();
  addColumn('sessions', 'node_id TEXT');
  db.run('CREATE TABLE IF NOT EXISTS owner_settings (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL)');
  db.run(`CREATE TABLE IF NOT EXISTS events (session_id INTEGER NOT NULL, json TEXT NOT NULL, time TEXT NOT NULL)`);
  db.run('CREATE INDEX IF NOT EXISTS events_session_id ON events(session_id)');
  db.run('CREATE TABLE IF NOT EXISTS reply_host (id INTEGER PRIMARY KEY CHECK(id = 1), uuid TEXT NOT NULL)');
  db.query('INSERT OR IGNORE INTO reply_host VALUES (1, ?)').run(randomUUID());
  db.run('CREATE TABLE IF NOT EXISTS secretary_replies (cursor INTEGER PRIMARY KEY, seen INTEGER NOT NULL)');
  db.run('CREATE INDEX IF NOT EXISTS unread_replies ON secretary_replies(cursor) WHERE seen = 0');
  db.run(`CREATE TRIGGER IF NOT EXISTS delete_reply AFTER DELETE ON events BEGIN
    DELETE FROM secretary_replies WHERE cursor = OLD.rowid;
  END`);
  // Messages confirmed to the client that have not reached a harness yet. They survive a restart.
  db.run(`CREATE TABLE IF NOT EXISTS pending_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL, urgent INTEGER NOT NULL, text TEXT NOT NULL, images TEXT NOT NULL)`);
  addColumn('pending_messages', 'in_flight INTEGER NOT NULL DEFAULT 0');
  addColumn('pending_messages', 'voice INTEGER NOT NULL DEFAULT 0');
  // A harness id can outlive many turns. Only acceptance of this turn permits a continuation.
  db.run('CREATE TABLE IF NOT EXISTS pending_reports (id TEXT PRIMARY KEY, child_id INTEGER NOT NULL, parent_id INTEGER NOT NULL, text TEXT NOT NULL)');
  db.run('CREATE TABLE IF NOT EXISTS active_turns (session_id INTEGER PRIMARY KEY)');
  addColumn('pending_messages', 'launch_failures INTEGER');
  // Stable client message identities survive queue resolution and process restarts.
  db.run('CREATE TABLE IF NOT EXISTS message_receipts (id TEXT PRIMARY KEY, session_id INTEGER NOT NULL, digest TEXT NOT NULL)');
  db.run('CREATE INDEX IF NOT EXISTS message_receipts_session_id ON message_receipts(session_id)');
  db.run(`CREATE TABLE IF NOT EXISTS schedules (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL, text TEXT NOT NULL, cron TEXT, next_run INTEGER, last_run INTEGER)`);
  db.run('DELETE FROM schedules WHERE cron IS NULL AND next_run IS NULL');
  db.run(`CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, session_id INTEGER NOT NULL, text TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  addColumn('notes', "title TEXT NOT NULL DEFAULT ''");
  db.run(`CREATE TABLE IF NOT EXISTS drafts (session_id INTEGER PRIMARY KEY, text TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  prepareSearch(db);
  return db;
}

export function writeEvent(db: Database, sessionId: number, event: unknown, time = new Date().toISOString()) {
  return db.transaction(() => {
    const id = Number(db.query('INSERT INTO events VALUES (?, ?, ?)').run(sessionId, JSON.stringify(event), time).lastInsertRowid);
    indexEvent(db, id, sessionId, event, time);
    return id;
  })();
}
