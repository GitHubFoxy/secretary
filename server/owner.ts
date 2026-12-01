import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const ownerFile = (folder: string) => `${folder}/owner.json`;
const agentsFile = (folder: string) => `${folder}/AGENTS.md`;
const startMarker = '<!-- secretary:owner -->';
const endMarker = '<!-- /secretary:owner -->';

// Целый или повреждённый блок Owner: имя в нём могло содержать маркеры, а закрывающий
// маркер мог потеряться. Нежадный поиск до конца сгенерированной фразы собирает блок
// целиком, включая мусор внутри старого имени.
const ownerBlockPattern = /<!-- secretary:owner -->\n## Owner\n\nВладельца зовут \*\*[\s\S]*?\*\*\. Обращайся к нему по имени\.\n(?:<!-- \/secretary:owner -->\n?)?/g;

export function ownerName(folder: string): string {
  try {
    const data = JSON.parse(readFileSync(ownerFile(folder), 'utf8'));
    return typeof data?.name === 'string' ? data.name : '';
  } catch { return ''; }
}

export function cleanOwnerName(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Имя должно быть строкой');
  const name = value.trim();
  if (!name) throw new Error('Введите имя');
  if (name.length > 80) throw new Error('Имя слишком длинное');
  if (!/^(?:[\p{L}\p{M}]| |-|'|\.)+$/u.test(name)) throw new Error('Имя содержит недопустимые символы');
  return name;
}

function ownerBlock(name: string) {
  return `${startMarker}\n## Owner\n\nВладельца зовут **${name}**. Обращайся к нему по имени.\n${endMarker}`;
}

// Убирает целые и повреждённые блоки Owner вместе с обрывками вокруг имён с маркерами
// и одинокими маркерами, чтобы восстановленный блок не оставил хвостов в остальном тексте.
function stripOwnerBlocks(text: string): string {
  return text
    .replace(ownerBlockPattern, '')
    .replace(/<!-- \/?secretary:owner -->\n?/g, '')
    .trim();
}

// The owner name is a small section in AGENTS.md: rebuild the file without owner blocks
// and append a fresh one, so edits through Profile never duplicate the block or lose
// the text around a damaged one.
export function saveOwnerName(folder: string, value: unknown): string {
  const name = cleanOwnerName(value);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(ownerFile(folder), JSON.stringify({ name }), { mode: 0o600 });

  const path = agentsFile(folder);
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const base = stripOwnerBlocks(text);
  writeFileSync(path, base ? `${base}\n\n${ownerBlock(name)}\n` : `${ownerBlock(name)}\n`);
  return name;
}
