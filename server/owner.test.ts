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

test('имя не может содержать маркеры, html и markdown', () => {
  expect(() => cleanOwnerName('Миша<!-- /secretary:owner -->')).toThrow('недопустимые');
  expect(() => cleanOwnerName('<!-- secretary:owner -->')).toThrow('недопустимые');
  expect(() => cleanOwnerName('**Миша**')).toThrow('недопустимые');
  expect(() => cleanOwnerName('Ми_ша')).toThrow('недопустимые');
  expect(() => cleanOwnerName('Ми\tша')).toThrow('недопустимые');
  expect(() => cleanOwnerName('Ми\u0007ша')).toThrow('недопустимые');
  expect(() => cleanOwnerName('Анна-Мария О\'Брайен.')).not.toThrow();
  expect(() => cleanOwnerName('Влад ЛидеЦ')).not.toThrow();
});

test('имя с маркером внутри не оставляет хвостов и второго блока', () => {
  const root = mkdtempSync(join(tmpdir(), 'secretary-owner-'));
  try {
    // Файл, испорченный сохранением имени с закрывающим маркером внутри.
    writeFileSync(join(root, 'AGENTS.md'),
      '# Мои инструкции\n\n<!-- secretary:owner -->\n## Owner\n\nВладельца зовут **Миша<!-- /secretary:owner -->**. Обращайся к нему по имени.\n<!-- /secretary:owner -->\n\nХвост пользователя.\n');
    saveOwnerName(root, 'Михаил');
    const text = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    expect(text).toContain('# Мои инструкции');
    expect(text).toContain('Хвост пользователя.');
    expect(text).toContain('Владельца зовут **Михаил**');
    expect(text).not.toContain('Миша');
    expect(text.match(/secretary:owner/g)).toHaveLength(2);
    expect(text.match(/Обращайся к нему по имени/g)).toHaveLength(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('блок без закрывающего маркера не обрезает текст после него', () => {
  const root = mkdtempSync(join(tmpdir(), 'secretary-owner-'));
  try {
    writeFileSync(join(root, 'AGENTS.md'),
      '# Инструкции\n\n<!-- secretary:owner -->\n## Owner\n\nВладельца зовут **Старое имя**. Обращайся к нему по имени.\n\nВажный текст после блока.\n');
    saveOwnerName(root, 'Михаил');
    const text = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    expect(text).toContain('# Инструкции');
    expect(text).toContain('Важный текст после блока.');
    expect(text).toContain('Владельца зовут **Михаил**');
    expect(text.match(/secretary:owner/g)).toHaveLength(2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
