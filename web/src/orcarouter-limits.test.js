import { expect, test } from 'bun:test';
import { formatUsd, orcarouterView } from './orcarouter-limits.js';

const updatedAt = '2026-12-01T10:00:00.000Z';

test('загрузка, ошибка и отсутствие ключа дают разные состояния карточки', () => {
  expect(orcarouterView(null)).toEqual({ kind: 'loading' });
  expect(orcarouterView(null, 'Нет связи')).toEqual({ kind: 'error', message: 'Нет связи' });
  const unavailable = orcarouterView({ state: 'unavailable', message: 'Ключ OrcaRouter не настроен на Host', updatedAt });
  expect(unavailable).toMatchObject({
    kind: 'unavailable', title: 'Баланс OrcaRouter недоступен', message: 'Ключ OrcaRouter не настроен на Host',
  });
  expect(unavailable.checkedAt.startsWith('Проверено ')).toBe(true);
  const error = orcarouterView({ state: 'error', message: 'OrcaRouter временно не отдаёт баланс', updatedAt });
  expect(error).toMatchObject({ kind: 'error', message: 'OrcaRouter временно не отдаёт баланс' });
  expect(error.checkedAt.startsWith('Проверено ')).toBe(true);
});

test('готовый баланс показывает доступное, кошелёк и время обновления', () => {
  expect(formatUsd(12.4)).toBe('$12.40');
  const view = orcarouterView({ state: 'ok', available: 12.4, wallet: 18.75, updatedAt });
  expect(view.kind).toBe('ready');
  expect(view.rows).toEqual([
    { label: 'Доступно', value: '$12.40', hint: 'Сколько можно потратить сейчас' },
    { label: 'В кошельке', value: '$18.75', hint: 'Баланс рабочего пространства' },
  ]);
  expect(view.updatedAt.startsWith('Обновлено ')).toBe(true);
});

test('нулевой баланс остаётся данными, а не пустым состоянием', () => {
  const view = orcarouterView({ state: 'ok', available: 0, wallet: 0, updatedAt });
  expect(view.rows[0].value).toBe('$0.00');
  expect(view.rows[1].value).toBe('$0.00');
});

test('отрицательный wallet показывается как есть', () => {
  const view = orcarouterView({ state: 'ok', available: 7.5, wallet: -2.5, updatedAt });
  expect(view.rows[0].value).toBe('$7.50');
  expect(view.rows[1].value).toBe('-$2.50');
});

test('срок действия ключа показывается только когда он есть', () => {
  const without = orcarouterView({ state: 'ok', available: 1, wallet: 1, updatedAt });
  expect(without.rows.some(row => row.label === 'Ключ действует до')).toBe(false);
  const withDate = orcarouterView({ state: 'ok', available: 1, wallet: 1, expiresAt: '2027-01-15T08:00:00.000Z', updatedAt });
  expect(withDate.rows.some(row => row.label === 'Ключ действует до' && row.value)).toBe(true);
});
