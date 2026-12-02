import { expect, test } from 'bun:test';
import { ownerInitial, ownerLabel } from './owner.js';

test('в интерфейсе показывается имя Owner, а без имени — нейтральный профиль', () => {
  expect(ownerLabel('Михаил')).toBe('Михаил');
  expect(ownerInitial('Михаил')).toBe('М');
  expect(ownerLabel('')).toBe('Профиль');
  expect(ownerInitial('  ')).toBe('П');
  expect(ownerLabel(undefined)).toBe('Профиль');
});
