import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const ownerFile = (folder: string) => `${folder}/owner.json`;
const agentsFile = (folder: string) => `${folder}/AGENTS.md`;
const startMarker = '<!-- secretary:owner -->';
const endMarker = '<!-- /secretary:owner -->';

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
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new Error('Имя содержит недопустимые символы');
  return name;
}

function ownerBlock(name: string) {
  return `${startMarker}\n## Owner\n\nВладельца зовут **${name}**. Обращайся к нему по имени.\n${endMarker}`;
}

// The owner name is a small section in AGENTS.md: update it in place so edits
// through Profile never duplicate the block or touch the rest of the text.
export function saveOwnerName(folder: string, value: unknown): string {
  const name = cleanOwnerName(value);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(ownerFile(folder), JSON.stringify({ name }), { mode: 0o600 });

  const path = agentsFile(folder);
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const block = ownerBlock(name);
  const start = text.indexOf(startMarker);
  let updated: string;
  if (start === -1) {
    const trimmed = text.trimEnd();
    updated = `${trimmed}${trimmed ? '\n\n' : ''}${block}\n`;
  } else {
    const end = text.indexOf(endMarker, start);
    updated = `${text.slice(0, start)}${block}${end === -1 ? '' : text.slice(end + endMarker.length)}`;
  }
  writeFileSync(path, updated);
  return name;
}
