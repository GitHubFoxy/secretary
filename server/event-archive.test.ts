import { archiveEvents } from './archive-events';
import { receivedMessage } from './message-receipts';
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { linkSync, existsSync, symlinkSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, writeEvent } from './database';
import { chatPage, chatHistory, chatTranscript } from './chat';
import { recall, prepareSearch } from './search';
import { replyHello, unreadReply } from './replies';
import { Session } from './session';
import { daySummary } from './day-summary';
import { createHash } from 'node:crypto';
import { confirmReply, replies, restoreReplies, unreadCounts } from './replies';
import { receiptFields } from './notification-log';
import { checkEvidence, prepareWatch } from './assignment-watch';
import { dismissPreference, preferences } from './commitments';
import {
  deleteArchivedEvents, eventArchiveStatus, eventById, eventRows, eventTime,
  hasEventArchive, hasSessionEvents, maxEventRowid, restoreArchivedEvents, verifyEventArchive,
} from './event-archive';

function snapshot(db: Database) {
  return db.query('SELECT rowid, session_id, time, hex(CAST(json AS BLOB)) AS bytes FROM events ORDER BY rowid').all();
}

function makeArchiveDb() {
  const db = openDatabase(':memory:');
  restoreReplies(db);
  const events: { id: number; session: number; event: any }[] = [];
  const add = (session: number, event: any) => {
    const id = writeEvent(db, session, event);
    events.push({ id, session, event });
    return id;
  };
  const user = (text: string) => ({ type: 'user', plainMessage: 1, queueId: 1, message: { role: 'user', content: text } });
  for (let i = 0; i < 8; i++) add(1, user('Уникальный вопрос один ' + i + ' ' + 'данные '.repeat(120)));
  add(1, { type: 'result', result: 'Уникальный ответ один ' + 'ответ '.repeat(140) });
  add(1, { type: 'status', status: 'running' });
  add(1, { type: 'result', result: 'Скрытая сводка', summaryPilot: 1 });
  const callEvent = add(2, { type: 'result', result: 'Старый звонок', callId: 'old-call' });
  add(2, { type: 'result', result: 'Уникальный ответ два' });
  add(3, { type: 'user', plainMessage: 1, queueId: 7, message: { role: 'user', content: 'Третья сессия' } });
  db.run('INSERT INTO secretary_replies(cursor, session_id, seen) VALUES (?, ?, 0)', [callEvent, 2]);
  db.run('INSERT INTO secretary_replies(cursor, session_id, seen) VALUES (?, ?, 0)', [events[8].id, 1]);
  return { db, events, callEvent, summaryEvent: events.find(e => e.event.summaryPilot === 1)!.id, summaryHidden: events.find(e => e.event.summaryPilot === 1)!.id };
}

test('по умолчанию схема архива событий не создаётся', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-no-archive-'));
  const path = join(dir, 'db.sqlite');
  try {
    const db = openDatabase(path);
    writeEvent(db, 1, { type: 'result', result: 'обычное событие' });
    expect(hasEventArchive(db)).toBe(false);
    expect(db.query("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'event_archive_%'").get()).toEqual({ n: 0 });
    db.close();
    const reopened = openDatabase(path);
    expect(hasEventArchive(reopened)).toBe(false);
    expect(reopened.query('SELECT count(*) AS n FROM events').get()).toEqual({ n: 1 });
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('архив событий по сессиям сохраняет rowid, время, байты JSON, поиск, историю и ответы', () => {
  const { db, events, callEvent, summaryEvent } = makeArchiveDb();
  try {
    const before = snapshot(db);
    const pageBefore = chatPage(db, 1);
    const historyBefore = chatHistory(db, 1, 50);
    const replyBefore = replies(db, 0);
    const recallBefore = recall(db, 1, 'Уникальный ответ');
    const callReplyBefore = db.query('SELECT count(*) AS n FROM chat_replies WHERE session_id = 2 AND cursor = ?').get(callEvent);
    expect(callReplyBefore).toEqual({ n: 0 });

    const summary = archiveEvents(db, { sessions: [1, 2], keepRecent: 1, blockBytes: 1024 });
    expect(summary.events).toBe(events.filter(e => e.session === 1 || e.session === 2).length - 2);
    expect(summary.sessions).toBe(2);
    expect(summary.blocks).toBeGreaterThan(2);
    expect(summary.compressedBytes).toBeLessThan(summary.bytes);

    expect(hasEventArchive(db)).toBe(true);
    expect(verifyEventArchive(db).events).toBe(summary.events);
    expect(db.query('SELECT count(*) AS n FROM events WHERE session_id = 1').get()).toEqual({ n: 1 });
    expect(db.query('SELECT count(*) AS n FROM events WHERE session_id = 2').get()).toEqual({ n: 1 });
    expect(db.query('SELECT count(*) AS n FROM events WHERE session_id = 3').get()).toEqual({ n: 1 });
    expect(db.query('SELECT count(*) AS n FROM event_archive_blocks b JOIN event_archive_index i ON i.block_id = b.id WHERE i.session_id <> b.session_id').get()).toEqual({ n: 0 });
    expect(db.query('SELECT count(*) AS n FROM event_archive_blocks WHERE session_id = 3').get()).toEqual({ n: 0 });

    for (const item of events) {
      const row = eventById(db, item.id);
      expect(row?.rowid).toBe(item.id);
      expect(row?.time).toBe(eventTime(db, item.id));
      expect(Buffer.from(row!.json, 'utf8').toString('hex')).toBe(Buffer.from(JSON.stringify(item.event), 'utf8').toString('hex'));
    }
    expect(chatPage(db, 1)).toEqual(pageBefore);
    expect(chatHistory(db, 1, 50)).toEqual(historyBefore);
    expect(replies(db, 0)).toEqual(replyBefore);
    expect(recall(db, 1, 'Уникальный ответ')).toEqual(recallBefore);
    expect(recall(db, 2, 'Уникальный ответ')).toHaveLength(1);
    expect(recall(db, 1, 'Скрытая сводка')).toEqual([]);

    const allRows = [...eventRows(db, 1, { order: 'asc' })];
    expect(allRows.map(r => r.rowid)).toEqual(events.filter(e => e.session === 1).map(e => e.id));
    expect(allRows.map(r => JSON.parse(r.json).summaryPilot === 1)).toEqual(events.filter(e => e.session === 1).map(e => e.event.summaryPilot === 1));
    const noSummary = [...eventRows(db, 1, { order: 'desc', excludeSummaryPilot: true })].map(r => r.rowid);
    expect(noSummary).not.toContain(summaryEvent);
    expect([...eventRows(db, 1, { afterRowid: events[2].id, beforeRowid: events[6].id, order: 'asc' })].map(r => r.rowid))
      .toEqual(events.slice(3, 6).map(e => e.id));
    expect([...eventRows(db, 1, { order: 'desc', limit: 3 })].map(r => r.rowid))
      .toEqual(events.filter(e => e.session === 1).slice(-3).map(e => e.id).reverse());

    expect(db.query('SELECT count(*) AS n FROM chat_replies WHERE session_id = 2 AND cursor = ?').get(callEvent)).toEqual({ n: 0 });
    expect(hasSessionEvents(db, 1)).toBe(true);
    expect(maxEventRowid(db, 1)).toBe(events.filter(e => e.session === 1).at(-1)!.id);

  } finally { try { db.close(); } catch {} }
});

test('поиск после перезапуска видит архивные события и не сбрасывает их', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-archive-search-'));
  const path = join(dir, 'db.sqlite');
  try {
    let db = openDatabase(path);
    writeEvent(db, 1, { type: 'user', message: { role: 'user', content: 'Архивная редкая фраза' } });
    writeEvent(db, 1, { type: 'result', result: 'Уникальный архивный ответ' });
    archiveEvents(db, { keepRecent: 0, blockBytes: 1024 });
    expect(db.query('SELECT count(*) AS n FROM events').get()).toEqual({ n: 0 });
    db.close();
    db = openDatabase(path);
    try {
      expect(recall(db, 1, 'редкая')).toHaveLength(1);
      expect(recall(db, 1, 'архивный')).toHaveLength(1);
      prepareSearch(db);
      expect(recall(db, 1, 'архивный')).toHaveLength(1);
      db.run('UPDATE search_projection SET version = 0');
    } finally { db.close(); }
    db = openDatabase(path);
    try {
      expect(recall(db, 1, 'редкая')).toHaveLength(1);
      expect(recall(db, 1, 'архивный')).toHaveLength(1);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('большое событие сверх предела остаётся в events, архив восстанавливает всё байт-в-байт', () => {
  const { db, events } = makeArchiveDb();
  try {
    const before = snapshot(db);
    const triggersBefore = db.query("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'events' ORDER BY name").all();
    const huge = writeEvent(db, 1, { type: 'result', result: 'очень большое ' + 'х'.repeat(5000) });
    const archiveSummary = archiveEvents(db, { sessions: [1, 2], keepRecent: 0, blockBytes: 2048, maxEventBytes: 2048 });
    expect(archiveSummary.events).toBe(events.filter(e => e.session === 1 || e.session === 2).length);
    expect(db.query('SELECT 1 FROM events WHERE rowid = ?').get(huge)).toBeTruthy();
    expect(db.query('SELECT 1 FROM event_archive_index WHERE event_rowid = ?').get(huge)).toBeNull();

    const restored1 = restoreArchivedEvents(db, { sessions: [1] });
    expect(restored1.events).toBe(archiveSummary.events - events.filter(e => e.session === 2).length);
    expect(db.query('SELECT count(*) AS n FROM event_archive_index WHERE session_id = 1').get()).toEqual({ n: 0 });
    expect(db.query('SELECT count(*) AS n FROM event_archive_index WHERE session_id = 2').get()).toEqual({ n: events.filter(e => e.session === 2).length });
    const restored2 = restoreArchivedEvents(db, { sessions: [2] });
    expect(restored2.events).toBe(events.filter(e => e.session === 2).length);
    const afterLive = snapshot(db).filter((row: any) => row.rowid !== huge);
    expect(afterLive).toEqual(before);
    expect(db.query('SELECT hex(CAST(json AS BLOB)) AS bytes FROM events WHERE rowid = ?').get(huge))
      .toEqual({ bytes: Buffer.from(JSON.stringify({ type: 'result', result: 'очень большое ' + 'х'.repeat(5000) })).toString('hex').toUpperCase() });
    const triggersAfter = db.query("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'events' ORDER BY name").all();
    expect(triggersAfter).toEqual(triggersBefore);
    expect(verifyEventArchive(db)).toEqual({ blocks: 0, events: 0, bytes: 0, compressedBytes: 0 });
    expect(db.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
  } finally { try { db.close(); } catch {} }
});

test('удаление архивной сессии очищает только её события, ответы и поиск', () => {
  const { db, events } = makeArchiveDb();
  try {
    archiveEvents(db, { sessions: [1, 2], keepRecent: 0, blockBytes: 1024 });
    const maxBefore = maxEventRowid(db, 2);
    db.transaction(() => {
      db.query('DELETE FROM events WHERE session_id = ?').run(2);
      deleteArchivedEvents(db, 2);
    })();
    expect(db.query('SELECT count(*) AS n FROM events WHERE session_id = 2').get()).toEqual({ n: 0 });
    expect(db.query('SELECT count(*) AS n FROM event_archive_index WHERE session_id = 2').get()).toEqual({ n: 0 });
    expect(db.query('SELECT count(*) AS n FROM event_archive_blocks WHERE session_id = 2').get()).toEqual({ n: 0 });
    expect(db.query('SELECT count(*) AS n FROM secretary_replies WHERE session_id = 2').get()).toEqual({ n: 0 });
    expect(recall(db, 2, 'Уникальный ответ')).toEqual([]);
    expect(db.query('SELECT count(*) AS n FROM event_archive_index WHERE session_id = 1').get())
      .toEqual({ n: events.filter(e => e.session === 1).length });
    const next = writeEvent(db, 2, { type: 'result', result: 'новый после архива' });
    expect(next).toBeGreaterThan(maxBefore);
    expect(recall(db, 1, 'Уникальный ответ')).toHaveLength(1);
  } finally { db.close(); }
});

test('повреждённый блок архива даёт явный отказ, а восстановление откатывается', () => {
  const { db, events } = makeArchiveDb();
  try {
    archiveEvents(db, { sessions: [1], keepRecent: 0, blockBytes: 1024 });
    const liveBefore = snapshot(db).filter((row: any) => row.session_id === 1);
    const blocksBefore = summaryBlocks(db, 1);
    const block = db.query('SELECT id, data FROM event_archive_blocks ORDER BY id DESC LIMIT 1').get() as { id: number; data: Uint8Array };
    const damaged = db.query('SELECT event_rowid FROM event_archive_index WHERE block_id = ? ORDER BY offset DESC LIMIT 1').get(block.id) as { event_rowid: number };
    const corrupt = Buffer.from(block.data);
    corrupt[corrupt.length - 1] ^= 0xff;
    db.run('UPDATE event_archive_blocks SET data = ? WHERE id = ?', [corrupt, block.id]);
    expect(() => eventById(db, damaged.event_rowid)).toThrow();
    expect(() => [...eventRows(db, 1)]).toThrow();
    expect(() => restoreArchivedEvents(db, { sessions: [1] })).toThrow();
    expect(db.query('SELECT count(*) AS n FROM events WHERE session_id = 1').get()).toEqual({ n: liveBefore.length });
    expect(db.query('SELECT count(*) AS n FROM event_archive_index WHERE session_id = 1').get())
      .toEqual({ n: events.filter(e => e.session === 1).length });
    expect(db.query('SELECT count(*) AS n FROM event_archive_blocks WHERE session_id = 1').get()).toEqual({ n: blocksBefore });
    expect(db.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
  } finally { db.close(); }
});

function summaryBlocks(db: Database, sessionId: number) {
  return (db.query('SELECT count(*) AS n FROM event_archive_blocks WHERE session_id = ?').get(sessionId) as { n: number }).n;
}


function archiveSimple(keepRecent = 0) {
  const db = openDatabase(':memory:');
  restoreReplies(db);
  const visible = writeEvent(db, 1, { type: 'result', result: 'видимый ответ' });
  const hidden = writeEvent(db, 1, { type: 'result', result: 'скрытая сводка', summaryPilot: 1 });
  const call = writeEvent(db, 1, { type: 'user', callId: 'call-1', message: { role: 'user', content: 'звонок' } });
  const ids = [visible, hidden, call];
  archiveEvents(db, { keepRecent, blockBytes: 1024 });
  return { db, ids, visible, hidden, call };
}

function counts(db: Database) {
  return {
    live: (db.query('SELECT count(*) AS n FROM events').get() as { n: number }).n,
    blocks: (db.query('SELECT count(*) AS n FROM event_archive_blocks').get() as { n: number }).n,
    index: (db.query('SELECT count(*) AS n FROM event_archive_index').get() as { n: number }).n,
  };
}

test('подмена любых полей индекса отклоняется при чтении, verify и restore без удаления', () => {
  const mutations = [
    'UPDATE event_archive_index SET offset = offset + 1 WHERE event_rowid = ?',
    'UPDATE event_archive_index SET length = length - 1 WHERE event_rowid = ?',
    "UPDATE event_archive_index SET time = 'tampered' WHERE event_rowid = ?",
    'UPDATE event_archive_index SET summary_pilot = 1 - summary_pilot WHERE event_rowid = ?',
    'UPDATE event_archive_index SET has_call_id = 1 - has_call_id WHERE event_rowid = ?',
    "UPDATE event_archive_index SET event_type = 'tampered' WHERE event_rowid = ?",
    'UPDATE event_archive_index SET block_id = block_id + 100 WHERE event_rowid = ?',
    'UPDATE event_archive_index SET session_id = session_id + 1 WHERE session_id = 1',
  ];
  for (const sql of mutations) {
    const { db, ids } = archiveSimple();
    const before = counts(db);
    if (sql.includes('?')) db.run(sql, [ids[0]]); else db.run(sql);
    expect(() => verifyEventArchive(db)).toThrow();
    expect(() => restoreArchivedEvents(db, { verify: false })).toThrow();
    expect(counts(db)).toEqual(before);
    expect(() => eventById(db, ids[0])).toThrow();
    expect(() => [...eventRows(db, 1, { order: 'asc' })]).toThrow();
    db.close();
  }
});

test('подмена rowid индекса, блока и метаданных блока отклоняется из-за независимых метаданных и JSON', () => {
  const { db, ids } = archiveSimple();
  const before = counts(db);
  db.run('UPDATE event_archive_index SET event_rowid = ? WHERE event_rowid = ?', [ids[0] + 100000, ids[0]]);
  expect(eventById(db, ids[0])?.rowid).toBe(ids[0]);
  expect(() => eventById(db, ids[0] + 100000)).toThrow();
  expect(() => [...eventRows(db, 1)]).toThrow();
  expect(() => verifyEventArchive(db)).toThrow();
  expect(() => restoreArchivedEvents(db, { verify: false })).toThrow();
  expect(counts(db).blocks).toBe(before.blocks);
  db.close();

  for (const mutation of [
    'session_id = session_id + 1', 'first_rowid = first_rowid + 1', 'last_rowid = last_rowid + 1',
    'event_count = event_count + 1', 'raw_size = raw_size + 1', "sha256 = 'bad'", "compressed_sha256 = 'bad'",
  ]) {
    const archive = archiveSimple();
    archive.db.run(`UPDATE event_archive_blocks SET ${mutation}`);
    expect(() => eventById(archive.db, archive.ids[0])).toThrow();
    expect(() => verifyEventArchive(archive.db)).toThrow();
    expect(() => restoreArchivedEvents(archive.db, { verify: false })).toThrow();
    archive.db.close();
  }

  const dataArchive = archiveSimple();
  const block = dataArchive.db.query('SELECT id, data FROM event_archive_blocks LIMIT 1').get() as { id: number; data: Uint8Array };
  const corrupted = Buffer.from(block.data); corrupted[corrupted.length - 1] ^= 0xff;
  dataArchive.db.run('UPDATE event_archive_blocks SET data = ? WHERE id = ?', [corrupted, block.id]);
  expect(() => eventById(dataArchive.db, dataArchive.ids[0])).toThrow();
  expect(() => verifyEventArchive(dataArchive.db)).toThrow();
  dataArchive.db.close();

  const inner = archiveSimple();
  const innerBlock = inner.db.query('SELECT id, data FROM event_archive_blocks LIMIT 1').get() as { id: number; data: Uint8Array };
  const raw = Buffer.from(Bun.zstdDecompressSync(innerBlock.data));
  const metaLength = raw.readUInt32LE(12);
  const meta = JSON.parse(raw.subarray(16, 16 + metaLength).toString('utf8'));
  meta.entries[0][5] = 1 - meta.entries[0][5];
  meta.entries[0][6] = 1 - meta.entries[0][6];
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  const header = Buffer.from(raw.subarray(0, 16));
  header.writeUInt32LE(metaBuf.length, 12);
  const tamperedRaw = Buffer.concat([header, metaBuf, raw.subarray(16 + metaLength)]);
  const compressed = Buffer.from(Bun.zstdCompressSync(tamperedRaw));
  const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
  inner.db.run('UPDATE event_archive_blocks SET raw_size = ?, sha256 = ?, compressed_sha256 = ?, data = ? WHERE id = ?',
    [tamperedRaw.length, hash(tamperedRaw), hash(compressed), compressed, innerBlock.id]);
  inner.db.run('UPDATE event_archive_index SET summary_pilot = ?, has_call_id = ? WHERE event_rowid = ?',
    [meta.entries[0][5], meta.entries[0][6], meta.entries[0][0]]);
  expect(() => eventById(inner.db, meta.entries[0][0])).toThrow();
  expect(() => verifyEventArchive(inner.db)).toThrow();
  inflateAndExpectThrow(inner.db);
  inner.db.close();
});

function inflateAndExpectThrow(db: Database) {
  expect(() => [...eventRows(db, 1)]).toThrow();
}

test('MCP raw не раскрывает скрытую сводку при подмене флага или ID', () => {
  const { db, hidden, visible } = archiveSimple();
  const callMcp = (after = 0) => Session.prototype.eventsForMcp.call({ db, id: 1 }, 10, after);
  const normal = callMcp();
  expect(normal.some((event: any) => event.type === 'result' && event.result === 'скрытая сводка')).toBe(false);
  expect(normal.some((event: any) => event.type === 'result' && event.result === 'видимый ответ')).toBe(true);
  db.run('UPDATE event_archive_index SET summary_pilot = 0 WHERE event_rowid = ?', [hidden]);
  expect(() => callMcp()).toThrow();
  expect(() => verifyEventArchive(db)).toThrow();
  expect(() => restoreArchivedEvents(db, { verify: false })).toThrow();
  db.close();

  const second = archiveSimple();
  const call2 = (after = 0) => Session.prototype.eventsForMcp.call({ db: second.db, id: 1 }, 10, after);
  second.db.run('UPDATE event_archive_index SET event_rowid = ? WHERE event_rowid = ?', [second.visible + 100000, second.visible]);
  expect(() => call2(0)).toThrow();
  second.db.close();
});

test('смена session_id индекса не уничтожает архив при restore', () => {
  const { db, ids } = archiveSimple();
  const before = counts(db);
  db.run('UPDATE event_archive_index SET session_id = 2 WHERE session_id = 1');
  expect(() => restoreArchivedEvents(db, { sessions: [1], verify: false })).toThrow();
  expect(counts(db)).toEqual(before);
  expect(() => verifyEventArchive(db)).toThrow();
  expect(counts(db)).toEqual(before);
  db.close();
});

test('неполная схема и удалённая meta не дают ложного успеха verify/status, restore не удаляет данные', () => {
  for (const action of [
    'DROP TABLE event_archive_meta',
    'DELETE FROM event_archive_meta',
    'DROP TABLE event_archive_index',
    'DELETE FROM event_archive_index',
    "UPDATE event_archive_meta SET value = '999' WHERE name = 'version'",
  ]) {
    const { db } = archiveSimple();
    const before = counts(db);
    db.run(action);
    expect(() => verifyEventArchive(db)).toThrow();
    expect(() => eventArchiveStatus(db)).toThrow();
    if (!action.includes('event_archive_meta')) expect(() => restoreArchivedEvents(db, { verify: false })).toThrow();
    expect((db.query('SELECT count(*) AS n FROM events').get() as { n: number }).n).toBe(before.live);
    if (action.includes('DELETE FROM event_archive_index')) expect(counts(db).blocks).toBe(before.blocks);
    db.close();
  }
});

test('удаление сессии убирает блоки, FTS и call_turns даже при утере индекса', () => {
  const db = openDatabase(':memory:');
  restoreReplies(db);
  const callEvent = writeEvent(db, 1, { type: 'user', callId: 'call-del', message: { role: 'user', content: 'звонок для удаления' } });
  writeEvent(db, 1, { type: 'result', result: 'ответ для удаления' });
  const other = writeEvent(db, 2, { type: 'result', result: 'чужой ответ' });
  archiveEvents(db, { sessions: [1, 2], keepRecent: 0, blockBytes: 1024 });
  expect((db.query('SELECT count(*) AS n FROM message_search WHERE session_id = 1').get() as { n: number }).n).toBeGreaterThan(0);
  expect((db.query('SELECT count(*) AS n FROM call_turns WHERE session_id = 1').get() as { n: number }).n).toBeGreaterThan(0);
  db.run('DELETE FROM event_archive_index WHERE session_id = 1');
  const removed = deleteArchivedEvents(db, 1);
  expect(removed.blocks).toBeGreaterThan(0);
  expect((db.query('SELECT count(*) AS n FROM event_archive_blocks WHERE session_id = 1').get() as { n: number }).n).toBe(0);
  expect((db.query('SELECT count(*) AS n FROM message_search WHERE session_id = 1').get() as { n: number }).n).toBe(0);
  expect((db.query('SELECT count(*) AS n FROM call_turns WHERE session_id = 1').get() as { n: number }).n).toBe(0);
  expect((db.query('SELECT count(*) AS n FROM event_archive_blocks WHERE session_id = 2').get() as { n: number }).n).toBeGreaterThan(0);
  expect((db.query('SELECT count(*) AS n FROM message_search WHERE session_id = 2').get() as { n: number }).n).toBeGreaterThan(0);
  expect(eventById(db, other)?.session_id).toBe(2);
  expect(() => verifyEventArchive(db)).not.toThrow();
  db.close();

  const dropped = openDatabase(':memory:');
  restoreReplies(dropped);
  writeEvent(dropped, 1, { type: 'user', callId: 'call-drop', message: { role: 'user', content: 'звонок при удалённой таблице' } });
  writeEvent(dropped, 2, { type: 'result', result: 'чужая сессия' });
  archiveEvents(dropped, { sessions: [1, 2], keepRecent: 0, blockBytes: 1024 });
  dropped.run('DROP TABLE event_archive_index');
  const cleaned = deleteArchivedEvents(dropped, 1);
  expect(cleaned.blocks).toBeGreaterThan(0);
  expect((dropped.query('SELECT count(*) AS n FROM event_archive_blocks WHERE session_id = 1').get() as { n: number }).n).toBe(0);
  expect((dropped.query('SELECT count(*) AS n FROM message_search WHERE session_id = 1').get() as { n: number }).n).toBe(0);
  expect((dropped.query('SELECT count(*) AS n FROM call_turns WHERE session_id = 1').get() as { n: number }).n).toBe(0);
  expect((dropped.query('SELECT count(*) AS n FROM event_archive_blocks WHERE session_id = 2').get() as { n: number }).n).toBeGreaterThan(0);
  dropped.close();
});

test('потеря строки индекса архивного ответа не скрывает ответ', () => {
  const db = openDatabase(':memory:');
  restoreReplies(db);
  const reply = writeEvent(db, 1, { type: 'result', result: 'архивный ответ' });
  archiveEvents(db, { keepRecent: 0, blockBytes: 1024 });
  db.run('DELETE FROM event_archive_index WHERE event_rowid = ?', [reply]);
  db.run('INSERT INTO secretary_replies(cursor, session_id, seen) VALUES (?, ?, 0)', [reply, 1]);
  const page = replies(db, 0);
  expect(page.items.map(item => item.cursor)).toEqual([reply]);
  expect(page.through).toBe(reply);
  expect(page.hasMore).toBe(false);
  expect(unreadReply(db, reply)?.cursor).toBe(reply);
  db.close();
});

test('replies проверяет сессию, конфликт rowid и не двигает курсор при отсутствии события', () => {
  const db = openDatabase(':memory:');
  restoreReplies(db);
  const first = writeEvent(db, 1, { type: 'result', result: 'первый ответ' });
  const gap = writeEvent(db, 1, { type: 'result', result: 'удалённый ответ' });
  const third = writeEvent(db, 1, { type: 'result', result: 'третий ответ' });
  db.run('DELETE FROM events WHERE rowid = ?', [gap]);
  for (const cursor of [first, gap, third]) db.run('INSERT INTO secretary_replies(cursor, session_id, seen) VALUES (?, ?, 0)', [cursor, 1]);
  expect(() => replies(db, 0)).toThrow();
  expect(() => replies(db, first)).toThrow();
  expect(replyHello(db).replyCursor).toBe(third);
  db.close();

  const conflict = openDatabase(':memory:');
  restoreReplies(conflict);
  const archived = writeEvent(conflict, 1, { type: 'result', result: 'архивный ответ' });
  archiveEvents(conflict, { keepRecent: 0, blockBytes: 1024 });
  conflict.run('INSERT INTO secretary_replies(cursor, session_id, seen) VALUES (?, ?, 0)', [archived, 1]);
  conflict.run('INSERT INTO events(rowid, session_id, json, time) VALUES (?, ?, ?, ?)',
    [archived, 2, JSON.stringify({ type: 'result', result: 'чужой live' }), new Date().toISOString()]);
  expect(() => replies(conflict, 0)).toThrow();
  expect(() => unreadReply(conflict, archived)).toThrow();
  conflict.close();

  const foreign = openDatabase(':memory:');
  restoreReplies(foreign);
  const foreignId = writeEvent(foreign, 2, { type: 'result', result: 'чужая сессия' });
  foreign.run('INSERT INTO secretary_replies(cursor, session_id, seen) VALUES (?, ?, 0)', [foreignId, 1]);
  expect(() => replies(foreign, 0)).toThrow();
  expect(() => unreadReply(foreign, foreignId)).toThrow();
  foreign.close();
});

test('FTS видит прямую вставку result после архивирования и prepareSearch', () => {
  const db = openDatabase(':memory:');
  writeEvent(db, 1, { type: 'result', result: 'обычный ответ' });
  db.run('INSERT INTO events(session_id, json, time) VALUES (?, ?, ?)',
    [1, JSON.stringify({ type: 'result', result: 'прямая редкая вставка' }), '2026-12-24T10:00:00.000Z']);
  archiveEvents(db, { keepRecent: 0, blockBytes: 1024 });
  prepareSearch(db);
  expect(recall(db, 1, 'редкая')).toHaveLength(1);
  expect(recall(db, 1, 'обычный')).toHaveLength(1);
  db.close();
});

test('verify обходит кеш и работает на readonly Database без изменения схемы', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-archive-readonly-'));
  const path = join(dir, 'db.sqlite');
  try {
    let db = openDatabase(path);
    writeEvent(db, 1, { type: 'result', result: 'событие' });
    archiveEvents(db, { keepRecent: 0, blockBytes: 1024 });
    expect(eventById(db, 1)?.session_id).toBe(1);
    expect(verifyEventArchive(db).blocks).toBe(1);
    const block = db.query('SELECT id, data FROM event_archive_blocks LIMIT 1').get() as { id: number; data: Uint8Array };
    const corrupted = Buffer.from(block.data); corrupted[1] ^= 0xff;
    db.run('UPDATE event_archive_blocks SET data = ? WHERE id = ?', [corrupted, block.id]);
    expect(() => verifyEventArchive(db)).toThrow();
    db.close();
    const ro = new Database(path, { readonly: true });
    try {
      const before = ro.query("SELECT group_concat(name || ':' || sql, '|') AS schema FROM sqlite_master").get();
      expect(() => verifyEventArchive(ro)).toThrow();
      expect(() => eventArchiveStatus(ro)).not.toThrow();
      const after = ro.query("SELECT group_concat(name || ':' || sql, '|') AS schema FROM sqlite_master").get();
      expect(after).toEqual(before);
    } finally { ro.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('day-summary читает архив без restore и работает на readonly базе', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-day-summary-'));
  const path = join(dir, 'db.sqlite');
  try {
    const db = openDatabase(path);
    db.run("INSERT INTO sessions(id, parent_id, harness, model, folder, status) VALUES (1, NULL, 'claude', 'opus', '/tmp', 'idle')");
    writeEvent(db, 1, { type: 'result', result: 'Архивный итог дня' }, '2026-12-24T10:00:00.000Z');
    writeEvent(db, 1, { type: 'result', result: 'Живой итог дня' }, '2026-12-24T11:00:00.000Z');
    archiveEvents(db, { keepRecent: 0, blockBytes: 1024 });
    db.close();
    const ro = new Database(path, { readonly: true });
    try {
      const rows = daySummary(ro, '2026-12-24') as any[];
      expect(rows.map(row => row.text)).toEqual(['Живой итог дня']);
    } finally { ro.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test('CLI verify/status работают readonly и не создают схему архива', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-cli-readonly-'));
  const path = join(dir, 'db.sqlite');
  try {
    let db = openDatabase(path);
    writeEvent(db, 1, { type: 'result', result: 'обычное событие' });
    db.close();
    const schemaBefore = new Database(path, { readonly: true }).query("SELECT group_concat(name || ':' || sql, '|') AS s FROM sqlite_master").get();
    const script = join(import.meta.dir, '..', 'scripts', 'sqlite-maintenance.ts');
    const env = { ...process.env, HOME: dir };
    for (const command of ['events-status', 'events-verify']) {
      const result = Bun.spawnSync([process.execPath, script, command, path], { env });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString()).archive).toBe(false);
    }
    const schemaAfter = new Database(path, { readonly: true }).query("SELECT group_concat(name || ':' || sql, '|') AS s FROM sqlite_master").get();
    expect(schemaAfter).toEqual(schemaBefore);
    db = openDatabase(path);
    archiveEvents(db, { keepRecent: 0, blockBytes: 1024 });
    db.close();
    const verify = Bun.spawnSync([process.execPath, script, 'events-verify', path], { env });
    expect(verify.exitCode).toBe(0);
    expect(JSON.parse(verify.stdout.toString()).events).toBe(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test('потеря строки индекса context_reset не возвращает старый контекст', () => {
  const db = openDatabase(':memory:');
  writeEvent(db, 1, { type: 'result', result: 'СТАРЫЙ КОНТЕКСТ' });
  const reset = writeEvent(db, 1, { type: 'context_reset' });
  writeEvent(db, 1, { type: 'result', result: 'НОВЫЙ КОНТЕКСТ' });
  archiveEvents(db, { keepRecent: 0, blockBytes: 1024 });
  db.run('DELETE FROM event_archive_index WHERE event_rowid = ?', [reset]);
  expect(hasSessionEvents(db, 1)).toBe(true);
  expect(eventById(db, reset)?.rowid).toBe(reset);
  const allRows = [...eventRows(db, 1, { order: 'asc' })];
  expect(allRows.map(row => row.rowid)).toContain(reset);
  expect(allRows.some(row => JSON.parse(row.json).type === 'context_reset')).toBe(true);
  const transcript = chatTranscript(db, 1);
  expect(transcript).toContain('НОВЫЙ КОНТЕКСТ');
  expect(transcript).not.toContain('СТАРЫЙ КОНТЕКСТ');
  expect(() => verifyEventArchive(db)).toThrow();
  expect(() => restoreArchivedEvents(db, { verify: false })).toThrow();
  db.run('DELETE FROM event_archive_index WHERE session_id = 1');
  expect(hasSessionEvents(db, 1)).toBe(true);
  expect(chatTranscript(db, 1)).not.toContain('СТАРЫЙ КОНТЕКСТ');
  db.close();
});

test('удаление блока второй сессии не даёт ложного успеха общего restore', () => {
  const db = openDatabase(':memory:');
  writeEvent(db, 1, { type: 'result', result: 'первая сессия' });
  writeEvent(db, 2, { type: 'result', result: 'вторая сессия' });
  archiveEvents(db, { keepRecent: 0, blockBytes: 1024 });
  const second = db.query('SELECT id FROM event_archive_blocks WHERE session_id = 2 LIMIT 1').get() as { id: number };
  const before = counts(db);
  db.run('DELETE FROM event_archive_blocks WHERE id = ?', [second.id]);
  expect(() => restoreArchivedEvents(db, { verify: false })).toThrow();
  expect(counts(db).live).toBe(0);
  expect(counts(db).blocks).toBe(before.blocks - 1);
  expect(counts(db).index).toBe(before.index);
  db.close();
});

test('day-summary не зависит от подмены времени в индексе архива', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretary-day-index-time-'));
  const path = join(dir, 'db.sqlite');
  try {
    const db = openDatabase(path);
    db.run("INSERT INTO sessions(id, parent_id, harness, model, folder, status) VALUES (1, NULL, 'claude', 'opus', '/tmp', 'idle')");
    const eventId = writeEvent(db, 1, { type: 'result', result: 'НОВЫЙ ИТОГ ДНЯ' }, '2026-12-24T10:00:00.000Z');
    archiveEvents(db, { keepRecent: 0, blockBytes: 1024 });
    db.run("UPDATE event_archive_index SET time = '1999-01-01T00:00:00.000Z' WHERE event_rowid = ?", [eventId]);
    db.close();
    const ro = new Database(path, { readonly: true });
    try {
      const rows = daySummary(ro, '2026-12-24') as any[];
      expect(rows.map(row => row.text)).toContain('НОВЫЙ ИТОГ ДНЯ');
    } finally { ro.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('обслуживание отклоняет ссылки до открытия WAL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-links-'));
  const path = join(dir, 'source');
  const db = openDatabase(path);
  try {
    writeEvent(db, 1, { type: 'result', result: 'test' });
    linkSync(path, join(dir, 'hard'));
    symlinkSync(path, join(dir, 'sym'));
    const script = join(import.meta.dir, '..', 'scripts', 'sqlite-maintenance.ts');
    for (const command of ['events-status', 'events-verify', 'events-compress', 'events-restore', 'day-summary', 'compact', 'backup-compress', 'backup-verify', 'backup-restore']) {
      for (const name of ['hard', 'sym']) {
        const alias = join(dir, name);
        const args = command === 'day-summary' ? ['2026-12-24'] : (command.startsWith('events-') || command === 'backup-verify') ? [] : [join(dir, 'out')];
        const result = Bun.spawnSync([process.execPath, script, command, alias, ...args]);
        expect(result.exitCode).toBe(1);
        expect(result.stderr.toString()).toContain('ссыл');
        for (const suffix of ['-wal', '-shm', '-journal']) expect(existsSync(alias + suffix)).toBe(false);
      }
    }
    expect(db.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
}, 60000);

test('повторное сжатие заполняет пропуски между событиями блока в порядке rowid', () => {
  const db = openDatabase(':memory:');
  const values = ['A', 'B'.repeat(1500), 'C'];
  for (const result of values) writeEvent(db, 1, { type: 'result', result });
  const before = snapshot(db);
  for (const maxEventBytes of [1024, 2048]) {
    archiveEvents(db, { blockBytes: 1024, maxEventBytes });
    expect(() => verifyEventArchive(db)).not.toThrow();
    expect([...eventRows(db, 1)].map(row => row.rowid)).toEqual([1, 2, 3]);
    expect([...eventRows(db, 1, { order: 'desc', limit: 2 })].map(row => row.rowid)).toEqual([3, 2]);
    expect(Session.prototype.eventsForMcp.call({ db, id: 1 }, 2, 0).map((e: any) => e.result)).toEqual(values.slice(1));
  }
  restoreArchivedEvents(db);
  expect(snapshot(db)).toEqual(before);
  db.close();
});

test('пропавший блок не позволяет выдать часть контекста или заменить FTS', () => {
  const db = openDatabase(':memory:');
  writeEvent(db, 1, { type: 'result', result: 'OLD'.repeat(500) });
  const reset = writeEvent(db, 1, { type: 'context_reset' });
  writeEvent(db, 1, { type: 'result', result: 'NEW'.repeat(500) });
  archiveEvents(db, { blockBytes: 1024 });
  expect(chatTranscript(db, 1)).not.toContain('OLD');
  db.run('DELETE FROM event_archive_blocks WHERE id = (SELECT block_id FROM event_archive_index WHERE event_rowid = ?)', [reset]);
  expect(() => eventRows(db, 1, { limit: 1 }).next()).toThrow();
  expect(() => chatTranscript(db, 1)).toThrow();
  expect(() => daySummary(db, '2026-12-24')).toThrow();
  expect(() => deleteArchivedEvents(db, 1)).toThrow();
  writeEvent(db, 2, { type: 'result', result: 'live' });
  expect(() => archiveEvents(db)).toThrow();
  expect(counts(db).live).toBe(1);
  db.run('UPDATE search_projection SET version = 0');
  const fts = () => db.query('SELECT rowid, * FROM message_search ORDER BY rowid').all();
  const before = fts();
  expect(() => prepareSearch(db)).toThrow();
  expect(fts()).toEqual(before);
  expect(db.query('SELECT version FROM search_projection').get()).toEqual({ version: 0 });
  db.close();
});

test('потеря блока с ответом не удаляет его из поиска при перестроении', () => {
  const db = openDatabase(':memory:');
  const id = writeEvent(db, 1, { type: 'result', result: 'искомый ответ' });
  archiveEvents(db);
  db.run('DELETE FROM event_archive_blocks');
  db.run('UPDATE search_projection SET version = 0');
  expect(() => prepareSearch(db)).toThrow();
  expect(db.query('SELECT text FROM message_search WHERE rowid = ?').get(id)).toEqual({ text: 'искомый ответ' });
  db.close();
});

test('архив сохраняет чистую историю, квитанции и дедупликацию в пределах одной просьбы', () => {
  const db = openDatabase(':memory:');
  try {
    restoreReplies(db);
    db.run("INSERT INTO owner_settings VALUES ('experimentalMode',1)");
    const add = (event:object) => writeEvent(db,1,event);
    const input = add({type:'user',clientMessageId:'a',queueId:1,savedAt:10,message:{role:'user',content:'Тест'}});
    const tool = {type:'owner_reply',replySource:'tool',text:'Ответ'};
    const reply = add(tool);
    const register = (cursor:number) => confirmReply(db,{cursor,sessionId:1,seen:false});
    expect(register(reply)).toHaveLength(1);
    const internal = add({type:'result',result:'Служебное',internalAnswer:true});
    const standard = add({type:'result',result:'Подтверждённый финал'});
    expect(confirmReply(db,{cursor:standard,sessionId:1,seen:false,standardTurn:true})).toHaveLength(1);
    add({type:'result',result:'Без подтверждения'});
    db.run('INSERT INTO secretary_replies(cursor,session_id,seen) VALUES (?,1,0)',[internal]);
    db.run("INSERT INTO owner_reply_outbox(id,seq,cursor) VALUES ('a',1,?)",[reply]);
    const read = () => ({
      messages:chatPage(db,1,undefined,undefined,true).messages.map(m=>m.cursor),
      notices:replies(db,0).items.map(m=>m.cursor),
      input:receiptFields(db,input,'user'), reply:receiptFields(db,reply,'agent'),
    });
    const before = read();
    expect(before.messages).toEqual([input,reply,standard]);
    expect(before.notices).toEqual([reply,standard]);
    archiveEvents(db,{keepRecent:0});
    expect(read()).toEqual(before);
    expect(unreadCounts(db).counts).toEqual({1:2});
    expect(register(add(tool))).toHaveLength(0);
    add({type:'user',clientMessageId:'b',message:{role:'user',content:'Ещё раз'}});
    expect(register(add(tool))).toHaveLength(1);
    expect(db.query('SELECT cursor FROM owner_reply_outbox').values()).toEqual([[reply]]);
    db.transaction(()=>deleteArchivedEvents(db,1))();
    expect(db.query('SELECT cursor FROM owner_reply_outbox').values()).toEqual([]);
  } finally { db.close(); }
});

test('архив сохраняет границу забывания при сверке и принятие только успешных предпочтений', () => {
  const db = openDatabase(':memory:');
  try {
    prepareWatch(db);
    db.run('CREATE TABLE job_tests(id TEXT PRIMARY KEY,file TEXT,code INTEGER)');
    db.run('CREATE TABLE dismissed_preferences(cursor INTEGER PRIMARY KEY)');
    const result = writeEvent(db,2,{type:'result',result:'Результат проверки'});
    db.run("INSERT INTO request_steps(id,session,kind,created,result) VALUES(20,2,'send',0,?)",[result]);
    db.run("INSERT INTO assignment_watch(task,step,owner,due) VALUES(20,20,2,0)");
    for (const id of [1,2,3,4]) {
      const session = id === 4 ? 2 : 1;
      const input = writeEvent(db,session,{type:'user',queueId:id,message:{content:'Отвечай кратко'}});
      db.run("INSERT INTO request_steps(id,session,kind,created,input,turn_id,state) VALUES(?,?,'request',0,?,?,?)",
        [id,session,input,id,id === 3 ? 'failed' : 'reported']);
    }
    archiveEvents(db,{keepRecent:0});
    expect(checkEvidence(db,2,20,0)).toContain('Результат проверки');
    expect(checkEvidence(db,2,20,result)).not.toContain('Результат проверки');
    expect(preferences(db)).toEqual([{value:'Отвечай кратко'}]);
    dismissPreference(db,'Предпочитаю краткие ответы');
    expect(db.query('SELECT count(*) FROM dismissed_preferences').values()).toEqual([[2]]);
    expect(preferences(db)).toEqual([]);
  } finally { db.close(); }
});

test('сбой создания схемы не мешает открытию Host и повторному архивированию', () => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-schema-'));
  const path = join(dir, 'test.sqlite');
  try {
    let db = openDatabase(path);
    let before;
    try {
      writeEvent(db, 1, {type:'result', result:'Тест схемы'});
      before = snapshot(db);
      db.run('CREATE INDEX event_archive_index ON events(session_id)');
      expect(() => archiveEvents(db)).toThrow();
      db.run('DROP INDEX event_archive_index');
    } finally { db.close(); }
    db = openDatabase(path);
    try {
      expect(hasEventArchive(db)).toBe(false);
      expect(snapshot(db)).toEqual(before);
      expect(archiveEvents(db).events).toBe(1);
      expect(restoreArchivedEvents(db).events).toBe(1);
      expect(snapshot(db)).toEqual(before);
    } finally { db.close(); }
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

for (const [invalid, rowid, json] of [
  ['UTF-8', 2, "CAST(X'7B2278223A22FF227D' AS TEXT)"],
  ['rowid=0', 0, "'{}'"],
] as const) test('невосстановимый блок сохраняет исходные события при ошибке ' + invalid, () => {
  const db = openDatabase(':memory:');
  try {
    writeEvent(db, 1, {type:'result', result:'A'.repeat(1200)});
    db.run(`INSERT INTO events(rowid,session_id,time,json) VALUES(?,1,'2026-01-01',${json})`, [rowid]);
    const before = snapshot(db);
    expect(() => archiveEvents(db,{blockBytes:1024})).toThrow();
    expect(snapshot(db)).toEqual(before);
    expect(verifyEventArchive(db).events).toBe(0);
    db.run('DELETE FROM events WHERE rowid=?', [rowid]);
    expect(archiveEvents(db).events).toBe(1);
    expect(restoreArchivedEvents(db).events).toBe(1);
    expect(snapshot(db)).toEqual(before.filter((row:any) => row.rowid !== rowid));
  } finally { db.close(); }
});

test('архив различает позднее подтверждение уточнения и принятие исходного сообщения', () => {
  const db = openDatabase(':memory:');
  try {
    const clientMessageId = crypto.randomUUID();
    const cursor = writeEvent(db, 1, {type:'delivery_uncertain',clientMessageId,text:'пример',queueId:1});
    writeEvent(db,2,{type:'user',clientMessageId,message:{content:'пример'}});
    writeEvent(db,1,{type:'steer_accepted',clientMessageId,queueId:2});
    archiveEvents(db);
    expect(receivedMessage(db,1,clientMessageId)).toBe(true);
    expect(receivedMessage(db,3,clientMessageId)).toBe(false);
    const refresh = () => chatPage(db,1,undefined,undefined,false,[cursor]).deliveryUpdates;
    expect(refresh()?.[0]?.agentReceived).toBeUndefined();
    writeEvent(db,1,{type:'steer_accepted',clientMessageId,queueId:1});
    archiveEvents(db);
    expect(refresh()).toMatchObject([{cursor,clientMessageId,superseded:false,agentReceived:true}]);
    writeEvent(db,1,{type:'user',clientMessageId,message:{content:'пример'}});
    archiveEvents(db);
    expect(refresh()).toEqual([{cursor,clientMessageId,superseded:true}]);
  } finally { db.close(); }
});

test('приватный маршрут отбирается до лимита для чтения и поиска в архиве и живой истории', () => {
  const db = openDatabase(':memory:');
  try {
    writeEvent(db,2,{type:'result',result:'сверка доступна',personalChat:true});
    for(let i=0;i<15;i++) writeEvent(db,2,{type:'result',result:'сверка скрыта',personalChat:false});
    archiveEvents(db,{keepRecent:2});
    expect(recall(db,2,'сверка',0,true).map(m=>m.text)).toEqual(['сверка доступна']);
    expect(chatHistory(db,2,1,0,true)).toMatchObject([{text:'сверка доступна'}]);
    expect(Session.prototype.eventsForMcp.call({db,id:2},1,0,true)).toMatchObject([{result:'сверка доступна'}]);
  } finally { db.close(); }
});
