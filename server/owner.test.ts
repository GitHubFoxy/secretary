import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanOwnerName, ownerName, saveInstructions, saveOwnerName } from './owner';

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

test('owner.json переносится в AGENTS.md и удаляется', () => {
  const root = mkdtempSync(join(tmpdir(), 'secretary-owner-'));
  try {
    writeFileSync(join(root, 'owner.json'), JSON.stringify({ name: 'Старое имя' }));
    expect(ownerName(root)).toBe('Старое имя');
    expect(existsSync(join(root, 'owner.json'))).toBe(false);
    const text = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    expect(text).toContain('Владельца зовут **Старое имя**');
    expect(ownerName(root)).toBe('Старое имя');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ошибка записи сохраняет owner.json для повторной миграции', () => {
  const root = mkdtempSync(join(tmpdir(), 'secretary-owner-'));
  try {
    const legacy = join(root, 'owner.json');
    const original = JSON.stringify({ name: 'Старое имя' });
    writeFileSync(legacy, original);
    const temporary = join(root, `AGENTS.md.${process.pid}.tmp`);
    mkdirSync(temporary);
    expect(ownerName(root)).toBe('');
    expect(readFileSync(legacy, 'utf8')).toBe(original);
    rmSync(temporary, { recursive: true });
    expect(ownerName(root)).toBe('Старое имя');
    expect(existsSync(legacy)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('повреждённый owner.json сохраняется при неудачной миграции', () => {
  const root = mkdtempSync(join(tmpdir(), 'secretary-owner-'));
  try {
    const legacy = join(root, 'owner.json');
    writeFileSync(legacy, '{broken');
    expect(ownerName(root)).toBe('');
    expect(readFileSync(legacy, 'utf8')).toBe('{broken');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('AGENTS.md сильнее остатка owner.json', () => {
  const root = mkdtempSync(join(tmpdir(), 'secretary-owner-'));
  try {
    saveOwnerName(root, 'Михаил');
    writeFileSync(join(root, 'owner.json'), JSON.stringify({ name: 'Миша' }));
    expect(ownerName(root)).toBe('Михаил');
    expect(existsSync(join(root, 'owner.json'))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('редактор инструкций сохраняет текст и блок Owner', () => {
  const root = mkdtempSync(join(tmpdir(), 'secretary-owner-'));
  try {
    saveOwnerName(root, 'Михаил');
    // Правка без блока: блок восстанавливается с текущим именем.
    saveInstructions(root, '# Инструкции\n\nНовый текст.\n');
    let text = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    expect(text).toContain('# Инструкции');
    expect(text).toContain('Новый текст.');
    expect(text).toContain('Владельца зовут **Михаил**');

    // Правка с новым именем в блоке.
    saveInstructions(root, `${text.replace('Михаил', 'Мария')}\nЕщё строка.\n`);
    text = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    expect(text).toContain('Владельца зовут **Мария**');
    expect(text).not.toContain('Михаил');
    expect(text).toContain('Ещё строка.');
    expect(text.match(/secretary:owner/g)).toHaveLength(2);
    expect(ownerName(root)).toBe('Мария');

    // Недопустимое имя в блоке отклоняется.
    expect(() => saveInstructions(root, '# Текст\n\n<!-- secretary:owner -->\n## Owner\n\nВладельца зовут **Ми<!-- x -->ша**. Обращайся к нему по имени.\n<!-- /secretary:owner -->\n')).toThrow('недопустимые');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
