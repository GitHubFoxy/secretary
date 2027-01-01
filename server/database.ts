import { initGeo } from './geo';
import { prepareTodos } from './todos';
import { prepareCommitments } from './commitments';
import { chatMessage } from './chat';
import { Database } from 'bun:sqlite';
import { indexEvent, prepareSearch } from './search';
export { recall } from './search';
import { chmodSync, closeSync, existsSync, linkSync, lstatSync, openSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { maxEventRowid, eventRows, eventSessionIds, parseEventRow, refreshChatRepliesView, upgradeEventArchiveSchema } from './event-archive';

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
  // SQLite inherits the database mode for newly created WAL and shared memory.
  if (path !== ':memory:' && process.platform !== 'win32') {
    for (const file of [path, path + '-wal', path + '-shm']) {
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (!info) {
        if (file === path) closeSync(openSync(path, 'wx', 0o600));
        continue;
      }
      if (!info.isFile() || info.nlink !== 1) throw Error('Ожидался отдельный файл базы Host');
      if ((info.mode & 0o777) !== 0o600) chmodSync(file, 0o600);
    }
  }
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
  addColumn('sessions', 'group_lead INTEGER NOT NULL DEFAULT 0');
  db.run(`CREATE TABLE IF NOT EXISTS model_changes (
    request_id TEXT PRIMARY KEY, session_id INTEGER NOT NULL, caller INTEGER NOT NULL,
    intent TEXT NOT NULL, settings TEXT NOT NULL, pending INTEGER NOT NULL
  )`);
  db.run('CREATE UNIQUE INDEX IF NOT EXISTS next_model ON model_changes(session_id) WHERE pending=1');
  // Legacy session consent must never become a shared rule.
  db.run('CREATE TABLE IF NOT EXISTS switch_rules(harness TEXT, model TEXT, source TEXT NOT NULL, settings TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(harness,model))');
  db.run('CREATE TABLE IF NOT EXISTS switch_settings(session INTEGER PRIMARY KEY, source TEXT NOT NULL, settings TEXT NOT NULL)');
  db.run('CREATE TABLE IF NOT EXISTS switch_decisions(uuid TEXT PRIMARY KEY COLLATE NOCASE, intent TEXT NOT NULL)');
  db.run('CREATE TABLE IF NOT EXISTS subscription_wait(scope TEXT PRIMARY KEY, retry_at INTEGER NOT NULL)');
  db.run('CREATE TABLE IF NOT EXISTS switch_pending(session INTEGER PRIMARY KEY, queue_id INTEGER UNIQUE NOT NULL, data TEXT NOT NULL)');
  db.run(`CREATE TABLE IF NOT EXISTS knowledge_grants (
    specialist INTEGER NOT NULL, key TEXT NOT NULL, zone TEXT NOT NULL, questions TEXT,
    revision INTEGER NOT NULL DEFAULT 0, publication TEXT, PRIMARY KEY(specialist,key)
  )`);
  addColumn('knowledge_grants','labels TEXT');
  db.run('CREATE TABLE IF NOT EXISTS knowledge_epoch (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL)');
  db.run('INSERT OR IGNORE INTO knowledge_epoch VALUES (1,0)');
  for (const action of ['INSERT','UPDATE OF questions','DELETE']) {
    db.run(`CREATE TRIGGER IF NOT EXISTS knowledge_version_${action.split(' ')[0]} AFTER ${action} ON knowledge_grants
      BEGIN UPDATE knowledge_epoch SET version=version+1; END`);
  }
  db.run(`CREATE TRIGGER IF NOT EXISTS clear_knowledge_labels AFTER UPDATE OF questions ON knowledge_grants
    WHEN NEW.questions IS NULL BEGIN
      UPDATE knowledge_grants SET labels=NULL WHERE specialist=NEW.specialist AND key=NEW.key;
    END`);
  db.run(`CREATE TRIGGER IF NOT EXISTS drop_knowledge AFTER DELETE ON sessions BEGIN
    DELETE FROM knowledge_grants WHERE specialist=OLD.id;
  END`);
  db.run(`CREATE TRIGGER IF NOT EXISTS revoke_knowledge AFTER UPDATE OF folder,parent_id,node_id,hidden,orphaned_worker ON sessions
    WHEN NEW.hidden OR NEW.orphaned_worker OR OLD.folder IS NOT NEW.folder OR
         OLD.parent_id IS NOT NEW.parent_id OR OLD.node_id IS NOT NEW.node_id
    BEGIN UPDATE knowledge_grants SET questions=NULL,publication=NULL,revision=revision+1
      WHERE specialist=OLD.id AND questions IS NOT NULL; END`);
  db.run('CREATE TABLE IF NOT EXISTS owner_settings (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL)');
  db.run(`CREATE TABLE IF NOT EXISTS events (session_id INTEGER NOT NULL, json TEXT NOT NULL, time TEXT NOT NULL)`);
  db.run('CREATE INDEX IF NOT EXISTS events_session_id ON events(session_id)');
  // Receipt lookups must not scan the whole chat (including large image events).
  db.run(`CREATE INDEX IF NOT EXISTS events_client_message ON events(session_id,json_extract(json,'$.clientMessageId'))
    WHERE instr(json,'"clientMessageId"')>0 AND json_valid(json)`);
  // Keep the deleted maximum so existing histories need no AUTOINCREMENT table rebuild.
  db.run('CREATE TABLE IF NOT EXISTS deleted_event_max (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id INTEGER NOT NULL)');
  db.run('INSERT OR IGNORE INTO deleted_event_max VALUES (1, 0)');
  db.run(`CREATE TRIGGER IF NOT EXISTS remember_deleted_event AFTER DELETE ON events BEGIN
    UPDATE deleted_event_max SET id = OLD.rowid WHERE id < OLD.rowid;
  END`);
  db.run('CREATE TABLE IF NOT EXISTS interrupt_receipts (session_id INTEGER NOT NULL, request_id TEXT NOT NULL, PRIMARY KEY(session_id,request_id)) WITHOUT ROWID');
  db.run('CREATE TRIGGER IF NOT EXISTS remove_interrupt_receipts AFTER DELETE ON sessions BEGIN DELETE FROM interrupt_receipts WHERE session_id=OLD.id; END');
  db.run('CREATE TABLE IF NOT EXISTS stopping_sessions (session_id INTEGER PRIMARY KEY)');
  db.run('CREATE TABLE IF NOT EXISTS voice_calls (id TEXT PRIMARY KEY, duration_ms INTEGER)');
  addColumn('voice_calls', 'interrupted INTEGER NOT NULL DEFAULT 0');
  db.transaction(() => {
    // #162 recreates events_call on startup. After a rollback it may have written more turns.
    const migrated = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='call_turns'").get();
    if (migrated && !db.query("SELECT 1 FROM sqlite_master WHERE type='index' AND name='events_call'").get()) return;
    db.run(`CREATE TABLE IF NOT EXISTS call_turns (
      session_id INTEGER NOT NULL, call_id TEXT NOT NULL, event_id INTEGER NOT NULL,
      role TEXT NOT NULL, text TEXT NOT NULL,
      PRIMARY KEY (session_id, call_id, event_id)
    ) WITHOUT ROWID`);
    for (const sessionId of eventSessionIds(db)) for (const row of eventRows(db, sessionId)) {
      const event = parseEventRow(row);
      if (event && typeof event === 'object' && 'callId' in event) saveCallTurn(db, row.session_id, row.rowid, event);
    }
    db.run('DROP INDEX IF EXISTS events_call');
  })();
  db.run('CREATE TABLE IF NOT EXISTS reply_host (id INTEGER PRIMARY KEY CHECK(id = 1), uuid TEXT NOT NULL)');
  db.query('INSERT OR IGNORE INTO reply_host VALUES (1, ?)').run(randomUUID());
  // Only pre-upgrade events can qualify as untagged historical replies.
  db.run('CREATE TABLE IF NOT EXISTS owner_chat_migration (id INTEGER PRIMARY KEY CHECK(id=1), through_cursor INTEGER NOT NULL)');
  if (!db.query('SELECT 1 FROM owner_chat_migration WHERE id=1').get())
    db.run('INSERT OR IGNORE INTO owner_chat_migration VALUES (1, ?)', [maxEventRowid(db, 1)]);
  db.run('CREATE TABLE IF NOT EXISTS secretary_replies (cursor INTEGER PRIMARY KEY, seen INTEGER NOT NULL)');
  // Existing rows belong exclusively to Secretary. No replay of historical thread events.
  addColumn('secretary_replies', 'session_id INTEGER NOT NULL DEFAULT 1');
  // Legacy seen flags have no timestamp. Do not invent a viewing time at migration.
  db.exec(`CREATE TABLE IF NOT EXISTS reply_times (
    cursor INTEGER PRIMARY KEY, registered_at INTEGER, seen_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS notification_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, cursor INTEGER NOT NULL, at INTEGER NOT NULL,
    device TEXT NOT NULL, client TEXT NOT NULL, reason TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS notices_by_reply ON notification_log(cursor,id);
  CREATE TRIGGER IF NOT EXISTS trim_notices AFTER INSERT ON notification_log BEGIN
    DELETE FROM notification_log WHERE id<=NEW.id-4096;
  END;
  CREATE TRIGGER IF NOT EXISTS register_reply_time AFTER INSERT ON secretary_replies BEGIN
    INSERT INTO reply_times(cursor,registered_at,seen_at)
    VALUES(NEW.cursor,round(unixepoch('subsec')*1000),CASE WHEN NEW.seen THEN round(unixepoch('subsec')*1000) END);
  END;
  CREATE TRIGGER IF NOT EXISTS mark_reply_time AFTER UPDATE OF seen ON secretary_replies
    WHEN OLD.seen=0 AND NEW.seen=1 BEGIN
    INSERT INTO reply_times(cursor,seen_at) VALUES(NEW.cursor,round(unixepoch('subsec')*1000))
      ON CONFLICT(cursor) DO UPDATE SET seen_at=excluded.seen_at;
  END;
  CREATE TRIGGER IF NOT EXISTS forget_reply_time AFTER DELETE ON secretary_replies BEGIN
    DELETE FROM reply_times WHERE cursor=OLD.cursor;
    DELETE FROM notification_log WHERE cursor=OLD.cursor;
  END;`);
  db.run('CREATE INDEX IF NOT EXISTS replies_by_session ON secretary_replies(session_id, cursor)');
  db.run('CREATE INDEX IF NOT EXISTS unread_replies ON secretary_replies(cursor) WHERE seen = 0');
  // Legacy call replies still advance Android's cursor, but have no message to read in chat.
  db.run('CREATE INDEX IF NOT EXISTS call_turns_by_event ON call_turns(session_id, event_id)');
  upgradeEventArchiveSchema(db);
  refreshChatRepliesView(db);
  db.run(`CREATE TRIGGER IF NOT EXISTS delete_reply AFTER DELETE ON events BEGIN
    DELETE FROM secretary_replies WHERE cursor = OLD.rowid;
  END`);
  // Messages confirmed to the client that have not reached a harness yet. They survive a restart.
  db.run(`CREATE TABLE IF NOT EXISTS pending_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL, urgent INTEGER NOT NULL, text TEXT NOT NULL, images TEXT NOT NULL)`);
  db.run(`CREATE TRIGGER IF NOT EXISTS clear_switch AFTER DELETE ON pending_messages BEGIN
    DELETE FROM switch_pending WHERE queue_id=OLD.id;
  END`);
  addColumn('pending_messages', 'in_flight INTEGER NOT NULL DEFAULT 0');
  addColumn('pending_messages', 'voice INTEGER NOT NULL DEFAULT 0');
  // A harness id can outlive many turns. Only acceptance of this turn permits a continuation.
  db.run('CREATE TABLE IF NOT EXISTS pending_reports (id TEXT PRIMARY KEY, child_id INTEGER NOT NULL, parent_id INTEGER NOT NULL, text TEXT NOT NULL)');
  addColumn('pending_reports', 'route INTEGER');
  // Keep the boundary after a context reset so a mixed transcript is never replayed.
  db.run(`CREATE TABLE IF NOT EXISTS chat_threads (
    session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    personal INTEGER NOT NULL, thread TEXT, PRIMARY KEY(session_id, personal)
  )`);
  // Bun may open SQLite with foreign key enforcement disabled.
  db.run('DELETE FROM chat_threads WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE id=chat_threads.session_id)');
  db.run(`CREATE TRIGGER IF NOT EXISTS delete_chat_threads AFTER DELETE ON sessions BEGIN
    DELETE FROM chat_threads WHERE session_id=OLD.id;
  END`);
  db.run(`CREATE TRIGGER IF NOT EXISTS reset_chat_threads AFTER UPDATE OF harness_session_id ON sessions
    WHEN NEW.harness_session_id IS NULL BEGIN
      UPDATE chat_threads SET thread=NULL WHERE session_id=NEW.id;
    END`);
  db.run('CREATE TABLE IF NOT EXISTS active_turns (session_id INTEGER PRIMARY KEY)');
  addColumn('active_turns', 'substitute_id INTEGER');
  addColumn('active_turns', 'explicit_parent INTEGER NOT NULL DEFAULT 0');
  addColumn('active_turns', 'delegated INTEGER NOT NULL DEFAULT 0');
  addColumn('pending_messages', 'launch_failures INTEGER');
  // Stable client message identities survive queue resolution and process restarts.
  db.run('CREATE TABLE IF NOT EXISTS message_receipts (id TEXT PRIMARY KEY, session_id INTEGER NOT NULL, digest TEXT NOT NULL)');
  db.run(`CREATE TABLE IF NOT EXISTS voice_operations (
    key TEXT PRIMARY KEY, intent TEXT NOT NULL, client_id TEXT UNIQUE NOT NULL, target INTEGER, status TEXT NOT NULL
  )`);
  addColumn('voice_operations', 'call_id TEXT');
  db.run('CREATE INDEX IF NOT EXISTS operations_by_call ON voice_operations(call_id)');
  addColumn('message_receipts', 'pending_id INTEGER');
  // Keep the reservation even after deletion. The first enqueue already persists its own receipt.
  db.run(`CREATE TABLE IF NOT EXISTS mcp_creations (
    id TEXT PRIMARY KEY, caller_id INTEGER NOT NULL, intent TEXT NOT NULL, child_id INTEGER
  )`);
  db.run('CREATE INDEX IF NOT EXISTS message_receipts_session_id ON message_receipts(session_id)');
  db.run(`CREATE TABLE IF NOT EXISTS schedules (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL, text TEXT NOT NULL, cron TEXT, next_run INTEGER, last_run INTEGER)`);
  addColumn('schedules', 'continuation INTEGER');
  addColumn('schedules', 'delegated INTEGER NOT NULL DEFAULT 0');
  db.run('DELETE FROM schedules WHERE cron IS NULL AND next_run IS NULL');
  db.run(`CREATE TABLE IF NOT EXISTS html_versions (
    id TEXT NOT NULL, session_id INTEGER NOT NULL, version INTEGER NOT NULL, title TEXT NOT NULL,
    html TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP, restoredFrom INTEGER, PRIMARY KEY(id,version))`);
  db.run(`CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, session_id INTEGER NOT NULL, text TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  addColumn('notes', "title TEXT NOT NULL DEFAULT ''");
  db.run(`CREATE TABLE IF NOT EXISTS draft_versions (session_id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, edit TEXT NOT NULL)`);
  db.run(`CREATE TABLE IF NOT EXISTS drafts (session_id INTEGER PRIMARY KEY, text TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  prepareTodos(db);
  prepareCommitments(db);
  prepareSearch(db);
  initGeo(db);
  addColumn('geo_rules', 'lastTurn TEXT');
  return db;
}

function saveCallTurn(db: Database, sessionId: number, id: number, event: unknown) {
  if (!event || typeof event !== 'object' || !('callId' in event) || typeof event.callId !== 'string') return;
  const message = chatMessage(event);
  if (message?.kind !== 'user' && message?.kind !== 'agent') return;
  const user = message.kind === 'user';
  const text = user ? message.text.replace(/^\[Голосовое \d+:\d\d\] /, '') : message.text;
  if (text) db.query('INSERT INTO call_turns VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id, call_id, event_id) DO NOTHING').run(sessionId, event.callId, id, user ? 'user' : 'assistant', text);
}

export function writeEvent(db: Database, sessionId: number, event: unknown, time = new Date().toISOString()) {
  return db.transaction(() => {
    const id = Number(db.query(`
      INSERT INTO events(rowid, session_id, json, time)
      SELECT max(id, coalesce((SELECT max(rowid) FROM events), 0)) + 1, ?, ?, ?
      FROM deleted_event_max
    `).run(sessionId, JSON.stringify(event), time).lastInsertRowid);
    saveCallTurn(db, sessionId, id, event);
    indexEvent(db, id, sessionId, event, time);
    return id;
  })();
}
