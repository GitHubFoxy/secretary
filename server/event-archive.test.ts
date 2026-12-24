import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, writeEvent } from './database';
import { chatPage, chatHistory } from './chat';
import { recall, prepareSearch } from './search';
import { replies, restoreReplies } from './replies';
import {
  archiveEvents, deleteArchivedEvents, eventArchiveStatus, eventById, eventRows, eventTime,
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
