import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';

const ownerFile = (folder: string) => `${folder}/owner.json`;
const agentsFile = (folder: string) => `${folder}/AGENTS.md`;
export const startMarker = '<!-- secretary:owner -->';
export const endMarker = '<!-- /secretary:owner -->';

export class OwnerError extends Error {}

// Целый или повреждённый блок Owner: имя в нём могло содержать маркеры, а закрывающий
// маркер мог потеряться. Нежадный поиск до конца сгенерированной фразы собирает блок
// целиком, включая мусор внутри старого имени.
const ownerBlockPattern = () => /<!-- secretary:owner -->\n## Owner\n\nВладельца зовут \*\*[\s\S]*?\*\*\. Обращайся к нему по имени\.\n(?:<!-- \/secretary:owner -->\n?)?/g;

export function cleanOwnerName(value: unknown): string {
  if (typeof value !== 'string') throw new OwnerError('Имя должно быть строкой');
  const name = value.trim();
  if (!name) throw new OwnerError('Введите имя');
  if (name.length > 80) throw new OwnerError('Имя слишком длинное');
  if (!/^(?:[\p{L}\p{M}]| |-|'|\.)+$/u.test(name)) throw new OwnerError('Имя содержит недопустимые символы');
  return name;
}

function isValidName(name: string): boolean {
  if (!name) return false;
  try { cleanOwnerName(name); return true; } catch { return false; }
}

function ownerBlock(name: string) {
  return `${startMarker}\n## Owner\n\nВладельца зовут **${name}**. Обращайся к нему по имени.\n${endMarker}`;
}

export function findOwnerBlock(text: string): string {
  return text.match(ownerBlockPattern())?.[0] ?? '';
}

// Убирает целые и повреждённые блоки Owner вместе с обрывками вокруг имён с маркерами
// и одинокими маркерами. Остальной текст, включая пробелы, не трогает.
export function stripOwnerBlocks(text: string): string {
  return text
    .replace(ownerBlockPattern(), '')
    .replace(/<!-- \/?secretary:owner -->\n?/g, '');
}

function extractOwnerName(text: string): string {
  return findOwnerBlock(text).match(/Владельца зовут \*\*([\s\S]*?)\*\*\./)?.[1] ?? '';
}

function writeFileAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

function joinWithBlock(text: string, name: string): string {
  const base = stripOwnerBlocks(text).replace(/\s+$/, '');
  return base ? `${base}\n\n${ownerBlock(name)}\n` : `${ownerBlock(name)}\n`;
}

// AGENTS.md — единственный источник имени Owner. owner.json — прошлое хранилище:
// при первом чтении его имя переносится в AGENTS.md, после чего файл удаляется,
// чтобы оба хранилища не расходились.
export function ownerName(folder: string): string {
  const path = agentsFile(folder);
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  let name = extractOwnerName(text);
  if (!isValidName(name)) {
    try {
      const migrated = cleanOwnerName(JSON.parse(readFileSync(ownerFile(folder), 'utf8'))?.name);
      writeFileAtomic(path, joinWithBlock(text, migrated));
      name = migrated;
    } catch {}
  }
  if (isValidName(name)) {
    try { unlinkSync(ownerFile(folder)); } catch {}
    return name;
  }
  return '';
}

export function saveOwnerName(folder: string, value: unknown): string {
  const name = cleanOwnerName(value);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = agentsFile(folder);
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  writeFileAtomic(path, joinWithBlock(text, name));
  try { unlinkSync(ownerFile(folder)); } catch {}
  return name;
}

// Редактор инструкций сохраняет AGENTS.md целиком. Блок Owner — часть этого файла,
// поэтому имя из присланного блока валидируется, а блок без имени восстанавливается
// с текущим именем: правка инструкций не должна потерять или испортить его.
export function saveInstructions(folder: string, value: unknown): void {
  if (typeof value !== 'string') throw new OwnerError('Инструкции должны быть текстом');
  const submitted = extractOwnerName(value);
  const name = submitted ? cleanOwnerName(submitted) : ownerName(folder);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileAtomic(agentsFile(folder), joinWithBlock(value, name));
}
