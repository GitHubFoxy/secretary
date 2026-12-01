import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanOwnerName, ownerName, saveOwnerName } from './owner';

test('имя Owner дописывается в AGENTS.md и правится без потери текста и дублей', () => {
  const root = mkdtempSync(join(tmpdir(), 'secretary-owner-'));
  try {
    writeFileSync(join(root, 'AGENTS.md'), '# Мои инструкции\n\nНе трогать этот текст.\n');
    expect(ownerName(root)).toBe('');

    expect(saveOwnerName(root, '  Миша  ')).toBe('Миша');
    expect(ownerName(root)).toBe('Миша');
    const first = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    expect(first).toContain('# Мои инструкции');
    expect(first).toContain('Не трогать этот текст.');
    expect(first).toContain('Владельца зовут **Миша**');

    expect(saveOwnerName(root, 'Михаил')).toBe('Михаил');
    const second = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    expect(second).toContain('**Михаил**');
    expect(second).not.toContain('**Миша**');
    expect(second.match(/secretary:owner/g)).toHaveLength(2);
    expect(second).toContain('# Мои инструкции');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('имя не должно быть пустым или содержать управляющие символы', () => {
  expect(() => cleanOwnerName('')).toThrow('Введите имя');
  expect(() => cleanOwnerName('   ')).toThrow('Введите имя');
  expect(() => cleanOwnerName('Ми\nша')).toThrow('недопустимые');
  expect(() => cleanOwnerName('а'.repeat(81))).toThrow('слишком длинное');
});
