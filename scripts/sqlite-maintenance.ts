#!/usr/bin/env bun
import { existsSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { openDatabase } from '../server/database';
import {
  archiveEvents, eventArchiveStatus, hasEventArchive, restoreArchivedEvents, verifyEventArchive,
} from '../server/event-archive';
import { compressBackup, restoreBackupArchive, verifyBackupArchive } from '../server/backup-archive';
import { compactDatabase } from '../server/sqlite-compact';
import { daySummary } from '../server/day-summary';

function usage() {
  console.error(`Использование:
  bun scripts/sqlite-maintenance.ts backup-compress <source.sqlite> <archive.zst>
  bun scripts/sqlite-maintenance.ts backup-verify <archive.zst>
  bun scripts/sqlite-maintenance.ts backup-restore <archive.zst> <destination.sqlite> [--overwrite] [--skip-sqlite-check]
  bun scripts/sqlite-maintenance.ts events-compress <database.sqlite> [--session ID ...] [--keep-recent N] [--before-rowid N] [--before-time ISO] [--block-bytes N] [--zstd-level N] [--max-event-bytes N]
  bun scripts/sqlite-maintenance.ts events-restore <database.sqlite> [--session ID ...] [--no-verify]
  bun scripts/sqlite-maintenance.ts events-verify <database.sqlite>
  bun scripts/sqlite-maintenance.ts events-status <database.sqlite>
  bun scripts/sqlite-maintenance.ts compact <source.sqlite> <destination.sqlite> [--overwrite] [--skip-sqlite-check]
  bun scripts/sqlite-maintenance.ts day-summary <database.sqlite> <YYYY-MM-DD>`);
}

function numberOption(value: string | undefined, name: string) {
  if (value === undefined || !/^-?\d+$/.test(value)) throw new Error('Нужно целое число для ' + name);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error('Некорректное число для ' + name);
  return parsed;
}

function parse(args: string[], valueFlags: string[], booleanFlags: string[] = []) {
  const positional: string[] = [];
  const values = new Map<string, string[]>();
  const booleans = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      if (booleanFlags.includes(arg)) { booleans.add(arg); continue; }
      if (!valueFlags.includes(arg)) throw new Error('Неизвестный параметр ' + arg);
      const value = args[++i];
      if (value === undefined) throw new Error('Не указано значение для ' + arg);
      values.set(arg, [...(values.get(arg) ?? []), value]);
    } else positional.push(arg);
  }
  return { positional, values, booleans };
}

function sessionIds(values: Map<string, string[]>) {
  const result: number[] = [];
  for (const raw of values.get('--session') ?? []) {
    for (const part of raw.split(',')) {
      if (!part) continue;
      const id = numberOption(part, '--session');
      if (id < 0) throw new Error('Некорректная сессия');
      result.push(id);
    }
  }
  return result.length ? [...new Set(result)] : undefined;
}

function openReadonly(path: string) {
  const db = new Database(path, { readonly: true });
  db.run('PRAGMA busy_timeout = 5000');
  return db;
}

function print(value: unknown) {
  console.log(JSON.stringify(value));
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === 'backup-compress') {
    const { positional } = parse(rest, []);
    if (positional.length !== 2) throw new Error('Нужны исходный файл и путь архива');
    print(compressBackup(positional[0], positional[1]));
  } else if (command === 'backup-verify') {
    const { positional } = parse(rest, []);
    if (positional.length !== 1) throw new Error('Нужен путь архива');
    print(verifyBackupArchive(positional[0]));
  } else if (command === 'backup-restore') {
    const { positional, booleans } = parse(rest, [], ['--overwrite', '--skip-sqlite-check']);
    if (positional.length !== 2) throw new Error('Нужны архив и путь назначения');
    print(restoreBackupArchive(positional[0], positional[1], {
      overwrite: booleans.has('--overwrite'),
      verifySqlite: !booleans.has('--skip-sqlite-check'),
    }));
  } else if (command === 'events-compress') {
    const { positional, values } = parse(rest, ['--session', '--keep-recent', '--before-rowid', '--before-time', '--block-bytes', '--zstd-level', '--max-event-bytes']);
    if (positional.length !== 1) throw new Error('Нужен путь базы данных');
    if (!existsSync(positional[0])) throw new Error('База данных не найдена');
    const sessions = sessionIds(values);
    const keepLatest = values.get('--keep-recent')?.at(-1);
    const beforeRowid = values.get('--before-rowid')?.at(-1);
    const beforeTime = values.get('--before-time')?.at(-1);
    const blockBytes = values.get('--block-bytes')?.at(-1);
    const zstdLevel = values.get('--zstd-level')?.at(-1);
    const maxEventBytes = values.get('--max-event-bytes')?.at(-1);
    const db = openDatabase(positional[0]);
    try {
      print(archiveEvents(db, {
        sessions,
        keepRecent: keepLatest === undefined ? 200 : numberOption(keepLatest, '--keep-recent'),
        ...(beforeRowid !== undefined && { beforeRowid: numberOption(beforeRowid, '--before-rowid') }),
        ...(beforeTime !== undefined && { beforeTime }),
        ...(blockBytes !== undefined && { blockBytes: numberOption(blockBytes, '--block-bytes') }),
        ...(zstdLevel !== undefined && { zstdLevel: numberOption(zstdLevel, '--zstd-level') }),
        ...(maxEventBytes !== undefined && { maxEventBytes: numberOption(maxEventBytes, '--max-event-bytes') }),
      }));
    } finally { db.close(); }
  } else if (command === 'events-restore') {
    const { positional, values, booleans } = parse(rest, ['--session'], ['--no-verify']);
    if (positional.length !== 1) throw new Error('Нужен путь базы данных');
    if (!existsSync(positional[0])) throw new Error('База данных не найдена');
    const sessions = sessionIds(values);
    const db = openDatabase(positional[0]);
    try {
      print(restoreArchivedEvents(db, { sessions, verify: !booleans.has('--no-verify') }));
    } finally { db.close(); }
  } else if (command === 'events-verify') {
    const { positional } = parse(rest, []);
    if (positional.length !== 1) throw new Error('Нужен путь базы данных');
    if (!existsSync(positional[0])) throw new Error('База данных не найдена');
    const db = openReadonly(positional[0]);
    try {
      if (!hasEventArchive(db)) print({ blocks: 0, events: 0, bytes: 0, compressedBytes: 0, archive: false });
      else print({ ...verifyEventArchive(db), archive: true });
    } finally { db.close(); }
  } else if (command === 'events-status') {
    const { positional } = parse(rest, []);
    if (positional.length !== 1) throw new Error('Нужен путь базы данных');
    if (!existsSync(positional[0])) throw new Error('База данных не найдена');
    const db = openReadonly(positional[0]);
    try { print({ ...eventArchiveStatus(db), archive: hasEventArchive(db) }); }
    finally { db.close(); }
  } else if (command === 'day-summary') {
    const { positional } = parse(rest, []);
    if (positional.length !== 2) throw new Error('Нужны путь базы данных и дата YYYY-MM-DD');
    if (!existsSync(positional[0])) throw new Error('База данных не найдена');
    const db = openReadonly(positional[0]);
    try { console.log(JSON.stringify(daySummary(db, positional[1]))); }
    finally { db.close(); }
  } else if (command === 'compact') {
    const { positional, booleans } = parse(rest, [], ['--overwrite', '--skip-sqlite-check']);
    if (positional.length !== 2) throw new Error('Нужны исходная и компактная базы данных');
    if (!existsSync(positional[0])) throw new Error('База данных не найдена');
    print(compactDatabase(positional[0], positional[1], {
      overwrite: booleans.has('--overwrite'),
      verifySqlite: !booleans.has('--skip-sqlite-check'),
    }));
  } else {
    usage();
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
