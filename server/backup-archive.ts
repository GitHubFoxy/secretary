import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readSync, renameSync,
  statSync, unlinkSync, writeSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';

export const BACKUP_BLOCK_BYTES = 128 * 1024;
export const BACKUP_ZSTD_LEVEL = 3;
const HEADER_BYTES = 80;
const FOOTER_BYTES = 32;
const INDEX_ENTRY_BYTES = 24;
const HEADER_MAGIC = Buffer.from('SECZSTD1');
const FOOTER_MAGIC = Buffer.from('SECZEND1');
const VERSION = 2;

export type BackupArchiveStats = {
  originalSize: number;
  compressedSize: number;
  blocks: number;
  sha256: string;
  ratio: number;
};
export type CompressBackupOptions = {
  blockBytes?: number;
  zstdLevel?: number;
  verifySqlite?: boolean;
  verifyArchive?: boolean;
};
export type RestoreBackupOptions = {
  overwrite?: boolean;
  verifySqlite?: boolean;
};
type IndexEntry = { offset: number; compressedLength: number; rawLength: number; crc32: number; compressedCrc32: number };
type Layout = {
  fileSize: number;
  blockBytes: number;
  originalSize: number;
  blockCount: number;
  indexOffset: number;
  sha256: string;
  zstdLevel: number;
  entries: IndexEntry[];
};

const crc32 = (data: Uint8Array) => Bun.hash.crc32(data) >>> 0;

function writeAll(fd: number, data: Uint8Array, position: number) {
  let written = 0;
  while (written < data.length) {
    const n = writeSync(fd, data, written, data.length - written, position + written);
    if (n <= 0) throw new Error('Не удалось записать файл');
    written += n;
  }
}

function readExact(fd: number, length: number, position: number) {
  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const n = readSync(fd, buffer, read, length - read, position + read);
    if (n <= 0) throw new Error('Файл обрезан или повреждён');
    read += n;
  }
  return buffer;
}

function readBlock(fd: number, length: number, position: number) {
  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const n = readSync(fd, buffer, read, length - read, position + read);
    if (n <= 0) break;
    read += n;
  }
  return read === length ? buffer : buffer.subarray(0, read);
}

function readHeader(fd: number) {
  const header = readExact(fd, HEADER_BYTES, 0);
  if (!header.subarray(0, 8).equals(HEADER_MAGIC)) throw new Error('Неверный формат архива резервной копии');
  const version = header.readUInt32LE(8);
  if (version !== VERSION) throw new Error('Неподдерживаемая версия архива резервной копии');
  const blockBytes = header.readUInt32LE(12);
  if (blockBytes < 1024 || blockBytes > 16 * 1024 * 1024) throw new Error('Некорректный размер блока архива');
  const originalSize = Number(header.readBigUInt64LE(16));
  const blockCount = Number(header.readBigUInt64LE(24));
  const indexOffset = Number(header.readBigUInt64LE(32));
  const digest = header.subarray(40, 72).toString('hex');
  const zstdLevel = header.readUInt32LE(72);
  if (!Number.isSafeInteger(originalSize) || !Number.isSafeInteger(blockCount) || !Number.isSafeInteger(indexOffset))
    throw new Error('Повреждён заголовок архива резервной копии');
  return { blockBytes, originalSize, blockCount, indexOffset, sha256: digest, zstdLevel };
}

function layoutFromFd(fd: number): Layout {
  const fileSize = fstatSync(fd).size;
  if (fileSize < HEADER_BYTES + FOOTER_BYTES) throw new Error('Архив резервной копии обрезан');
  const header = readHeader(fd);
  const footer = readExact(fd, FOOTER_BYTES, fileSize - FOOTER_BYTES);
  if (!footer.subarray(0, 8).equals(FOOTER_MAGIC)) throw new Error('Повреждён конец архива резервной копии');
  const footerIndexOffset = Number(footer.readBigUInt64LE(8));
  const footerBlockCount = Number(footer.readBigUInt64LE(16));
  const footerOriginalSize = Number(footer.readBigUInt64LE(24));
  if (footerIndexOffset !== header.indexOffset || footerBlockCount !== header.blockCount || footerOriginalSize !== header.originalSize)
    throw new Error('Заголовок и конец архива не совпадают');
  const expectedBlocks = Math.ceil(header.originalSize / header.blockBytes);
  if (header.blockCount !== expectedBlocks) throw new Error('Не совпало число блоков архива');
  if (header.indexOffset < HEADER_BYTES) throw new Error('Повреждён индекс архива');
  const indexBytes = header.blockCount * INDEX_ENTRY_BYTES;
  if (header.indexOffset + indexBytes + FOOTER_BYTES !== fileSize) throw new Error('Размер архива не совпадает с индексом');
  const index = readExact(fd, indexBytes, header.indexOffset);
  const entries: IndexEntry[] = [];
  let expectedOffset = HEADER_BYTES;
  for (let i = 0; i < header.blockCount; i++) {
    const entry = index.subarray(i * INDEX_ENTRY_BYTES, (i + 1) * INDEX_ENTRY_BYTES);
    const offset = Number(entry.readBigUInt64LE(0));
    const compressedLength = entry.readUInt32LE(8);
    const rawLength = entry.readUInt32LE(12);
    const crc = entry.readUInt32LE(16);
    const compressedCrc = entry.readUInt32LE(20);
    const expectedRaw = i === header.blockCount - 1
      ? header.originalSize - i * header.blockBytes
      : header.blockBytes;
    if (!Number.isSafeInteger(offset) || offset !== expectedOffset || compressedLength === 0 ||
        rawLength !== expectedRaw)
      throw new Error('Повреждён индекс архива резервной копии');
    if (offset + compressedLength > header.indexOffset) throw new Error('Блок архива выходит за границы файла');
    entries.push({ offset, compressedLength, rawLength, crc32: crc, compressedCrc32: compressedCrc });
    expectedOffset = offset + compressedLength;
  }
  if (expectedOffset !== header.indexOffset) throw new Error('Индекс архива не совпадает с блоками');
  return { fileSize, ...header, entries };
}

export function verifySqliteFile(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    const rows = db.query('PRAGMA integrity_check').all() as { integrity_check: string }[];
    if (rows.length !== 1 || rows[0].integrity_check !== 'ok') throw new Error('Резервная копия повреждена');
  } finally {
    db.close();
  }
}

function statsFor(layout: Layout, compressedSize: number): BackupArchiveStats {
  return {
    originalSize: layout.originalSize,
    compressedSize,
    blocks: layout.blockCount,
    sha256: layout.sha256,
    ratio: layout.originalSize ? 1 - compressedSize / layout.originalSize : 0,
  };
}

function decodeEntry(fd: number, entry: IndexEntry) {
  const compressed = readExact(fd, entry.compressedLength, entry.offset);
  if (crc32(compressed) !== entry.compressedCrc32) throw new Error('Повреждён блок архива резервной копии');
  let raw: Buffer;
  try {
    raw = Buffer.from(Bun.zstdDecompressSync(compressed));
  } catch {
    throw new Error('Повреждён блок архива резервной копии');
  }
  if (raw.length !== entry.rawLength || crc32(raw) !== entry.crc32)
    throw new Error('Повреждён блок архива резервной копии');
  return raw;
}

export function verifyBackupArchive(archive: string): BackupArchiveStats {
  const fd = openSync(archive, 'r');
  try {
    const layout = layoutFromFd(fd);
    const digest = createHash('sha256');
    let total = 0;
    for (const entry of layout.entries) {
      const raw = decodeEntry(fd, entry);
      digest.update(raw);
      total += raw.length;
    }
    if (total !== layout.originalSize || digest.digest('hex') !== layout.sha256)
      throw new Error('Контрольная сумма архива резервной копии не совпала');
    return statsFor(layout, fstatSync(fd).size);
  } finally {
    closeSync(fd);
  }
}

export function readBackupBlock(archive: string, index: number): Buffer {
  const fd = openSync(archive, 'r');
  try {
    const layout = layoutFromFd(fd);
    if (!Number.isSafeInteger(index) || index < 0 || index >= layout.entries.length) throw new Error('Нет такого блока архива');
    return decodeEntry(fd, layout.entries[index]);
  } finally {
    closeSync(fd);
  }
}

export function compressBackup(source: string, destination: string, options: CompressBackupOptions = {}): BackupArchiveStats {
  const blockBytes = options.blockBytes ?? BACKUP_BLOCK_BYTES;
  const zstdLevel = options.zstdLevel ?? BACKUP_ZSTD_LEVEL;
  if (!Number.isSafeInteger(blockBytes) || blockBytes < 1024 || blockBytes > 16 * 1024 * 1024) throw new Error('Некорректный размер блока');
  if (!Number.isInteger(zstdLevel) || zstdLevel < 1 || zstdLevel > 22) throw new Error('Некорректный уровень zstd');
  if (!existsSync(source)) throw new Error('Исходная резервная копия не найдена');
  if (existsSync(destination)) throw new Error('Архив уже существует');
  if (resolve(source) === resolve(destination)) throw new Error('Пути источника и архива совпадают');
  if (options.verifySqlite !== false) verifySqliteFile(source);
  const sourceStat = statSync(source);
  if (!sourceStat.isFile()) throw new Error('Источник не является файлом');
  const originalSize = sourceStat.size;
  const blockCount = Math.ceil(originalSize / blockBytes);
  if (blockCount > 0xffffffff) throw new Error('Слишком большой файл');
  mkdirSync(dirname(resolve(destination)), { recursive: true, mode: 0o700 });
  const temp = `${destination}.tmp-${randomUUID()}`;
  const input = openSync(source, 'r');
  const output = openSync(temp, 'wx', 0o600);
  let digestHex = '';
  try {
    writeAll(output, Buffer.alloc(HEADER_BYTES), 0);
    const digest = createHash('sha256');
    const entries: IndexEntry[] = [];
    let offset = HEADER_BYTES;
    for (let i = 0; i < blockCount; i++) {
      const block = readBlock(input, Math.min(blockBytes, originalSize - i * blockBytes), i * blockBytes);
      if (!block.length) throw new Error('Исходный файл изменился во время сжатия');
      digest.update(block);
      const compressed = Buffer.from(Bun.zstdCompressSync(block, { level: zstdLevel }));
      if (!compressed.length) throw new Error('Не удалось сжать блок резервной копии');
      writeAll(output, compressed, offset);
      entries.push({ offset, compressedLength: compressed.length, rawLength: block.length, crc32: crc32(block), compressedCrc32: crc32(compressed) });
      offset += compressed.length;
    }
    digestHex = digest.digest('hex');
    const indexOffset = offset;
    const index = Buffer.allocUnsafe(entries.length * INDEX_ENTRY_BYTES);
    entries.forEach((entry, i) => {
      const base = i * INDEX_ENTRY_BYTES;
      index.writeBigUInt64LE(BigInt(entry.offset), base);
      index.writeUInt32LE(entry.compressedLength, base + 8);
      index.writeUInt32LE(entry.rawLength, base + 12);
      index.writeUInt32LE(entry.crc32, base + 16);
      index.writeUInt32LE(entry.compressedCrc32, base + 20);
    });
    writeAll(output, index, indexOffset);
    const footer = Buffer.alloc(FOOTER_BYTES);
    FOOTER_MAGIC.copy(footer, 0);
    footer.writeBigUInt64LE(BigInt(indexOffset), 8);
    footer.writeBigUInt64LE(BigInt(entries.length), 16);
    footer.writeBigUInt64LE(BigInt(originalSize), 24);
    writeAll(output, footer, indexOffset + index.length);
    const header = Buffer.alloc(HEADER_BYTES);
    HEADER_MAGIC.copy(header, 0);
    header.writeUInt32LE(VERSION, 8);
    header.writeUInt32LE(blockBytes, 12);
    header.writeBigUInt64LE(BigInt(originalSize), 16);
    header.writeBigUInt64LE(BigInt(entries.length), 24);
    header.writeBigUInt64LE(BigInt(indexOffset), 32);
    Buffer.from(digestHex, 'hex').copy(header, 40);
    header.writeUInt32LE(zstdLevel, 72);
    header.writeUInt32LE(0, 76);
    writeAll(output, header, 0);
    fsyncSync(output);
  } catch (error) {
    try { closeSync(output); } catch {}
    try { closeSync(input); } catch {}
    try { unlinkSync(temp); } catch {}
    throw error;
  }
  closeSync(output);
  closeSync(input);
  try {
    if (options.verifyArchive !== false) verifyBackupArchive(temp);
    linkSync(temp, destination);
    unlinkSync(temp);
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    throw error;
  }
  const compressedSize = statSync(destination).size;
  return {
    originalSize,
    compressedSize,
    blocks: blockCount,
    sha256: digestHex,
    ratio: originalSize ? 1 - compressedSize / originalSize : 0,
  };
}

export function restoreBackupArchive(archive: string, destination: string, options: RestoreBackupOptions = {}): BackupArchiveStats {
  if (!existsSync(archive)) throw new Error('Архив резервной копии не найден');
  if (!options.overwrite && existsSync(destination)) throw new Error('Файл назначения уже существует');
  if (resolve(archive) === resolve(destination)) throw new Error('Пути архива и назначения совпадают');
  mkdirSync(dirname(resolve(destination)), { recursive: true, mode: 0o700 });
  const temp = `${destination}.tmp-${randomUUID()}`;
  const input = openSync(archive, 'r');
  let output: number | undefined;
  let result: BackupArchiveStats;
  try {
    const layout = layoutFromFd(input);
    output = openSync(temp, 'wx', 0o600);
    const digest = createHash('sha256');
    let position = 0;
    for (const entry of layout.entries) {
      const raw = decodeEntry(input, entry);
      writeAll(output, raw, position);
      position += raw.length;
      digest.update(raw);
    }
    if (position !== layout.originalSize || digest.digest('hex') !== layout.sha256)
      throw new Error('Контрольная сумма архива резервной копии не совпала');
    fsyncSync(output);
    closeSync(output);
    output = undefined;
    if (options.verifySqlite !== false) verifySqliteFile(temp);
    if (!options.overwrite && existsSync(destination)) throw new Error('Файл назначения уже существует');
    if (options.overwrite) renameSync(temp, destination);
    else {
      linkSync(temp, destination);
      unlinkSync(temp);
    }
    result = statsFor(layout, fstatSync(input).size);
  } catch (error) {
    if (output !== undefined) {
      try { closeSync(output); } catch {}
    }
    try { unlinkSync(temp); } catch {}
    closeSync(input);
    throw error;
  }
  closeSync(input);
  return result;
}

export function backupArchiveStats(archive: string): BackupArchiveStats {
  const fd = openSync(archive, 'r');
  try {
    const layout = layoutFromFd(fd);
    return statsFor(layout, fstatSync(fd).size);
  } finally {
    closeSync(fd);
  }
}
