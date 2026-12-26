import { expect, test } from 'bun:test';
import { opencodeWindows } from './opencode-limits.js';

const now = Date.parse('2026-12-03T00:00:00Z');
const windows = (weekly, monthly) => [
  { id: 'rolling', percent: 0, resetsAt: '2026-12-03T05:00:00Z', limited: false },
  { id: 'weekly', percent: weekly, resetsAt: '2026-12-06T00:00:00Z', limited: weekly >= 100 },
  { id: 'monthly', percent: monthly, resetsAt: '2026-12-27T00:00:00Z', limited: monthly >= 100 },
];

test.each([[100, 16, 'weekly'], [0, 100, 'monthly']])('исчерпанное окно %s блокирует rolling', (weekly, monthly, id) => {
  const result = opencodeWindows(windows(weekly, monthly), now);
  expect(result[0]).toMatchObject({ percent: 0, effectivePercent: 100, blockedBy: [id] });
  expect(result[0].effectiveResetsAt).toBe(id === 'weekly' ? windows(weekly, monthly)[1].resetsAt : windows(weekly, monthly)[2].resetsAt);
});

test('при двух блокирующих окнах rolling ждёт позднейшего сброса', () => {
  const result = opencodeWindows(windows(100, 100), now)[0];
  expect(result.blockedBy).toEqual(['weekly', 'monthly']);
  expect(result.effectiveResetsAt).toBe('2026-12-27T00:00:00Z');
});

test('неизвестный сброс блокирующего окна не обещает срок разблокировки', () => {
  const data = windows(100, 100);
  data[2].resetsAt = undefined;
  const rolling = opencodeWindows(data, now)[0];
  expect(rolling).toMatchObject({ blockedBy: ['weekly', 'monthly'], effectivePercent: 100 });
  expect(rolling.effectiveResetsAt).toBeUndefined();
});

test('исчерпанный rolling сохраняет фактический нулевой остаток и пояснение доступности', () => {
  const data = windows(100, 16);
  data[0].percent = 100;
  data[0].limited = true;
  expect(opencodeWindows(data, now)[0]).toMatchObject({ percent: 100, blockedBy: ['weekly'], effectivePercent: 100 });
});

test.each([
  ['поздний', '2026-12-07T00:00:00Z'],
  ['неизвестный', undefined],
])('при исчерпанном weekly %s сброс rolling определяет общий срок', (_, resetsAt) => {
  const data = windows(100, 16);
  data[0] = { ...data[0], percent: 100, limited: true, resetsAt };
  expect(opencodeWindows(data, now)[0].effectiveResetsAt).toBe(resetsAt);
});

test('истёкший limited weekly ожидает свежий ответ и не обещает срок', () => {
  const data = windows(100, 16);
  data[1].resetsAt = '2026-12-02T00:00:00Z';
  const result = opencodeWindows(data, now);
  expect(result[0]).toMatchObject({ blockedBy: ['weekly'], waitingForRefresh: true, effectivePercent: 100 });
  expect(result[0].effectiveResetsAt).toBeUndefined();
  expect(result[1].waitingForRefresh).toBe(true);
});

test('истёкшая limited дата одного из окон оставляет общий срок неизвестным', () => {
  const data = windows(100, 100);
  data[1].resetsAt = '2026-12-02T00:00:00Z';
  const result = opencodeWindows(data, now)[0];
  expect(result.blockedBy).toEqual(['weekly', 'monthly']);
  expect(result.waitingForRefresh).toBe(true);
  expect(result.effectiveResetsAt).toBeUndefined();
});

test('доступные окна сохраняют фактический остаток', () => {
  expect(opencodeWindows(windows(16, 16), now)[0]).toEqual(windows(16, 16)[0]);
});

test('месячный лимит блокирует неделю, сохраняя исходные 84% и срок сброса', () => {
  const data = windows(16, 100);
  const weekly = opencodeWindows(data, now)[1];
  expect(weekly).toMatchObject({ ...data[1], effectivePercent: 100, blockedBy: ['monthly'], effectiveResetsAt: data[2].resetsAt });
  expect(data[1].effectivePercent).toBeUndefined();
  expect(opencodeWindows(windows(16, 0), now)[1]).toEqual(data[1]);
});

test('все зависимые окна ждут обновления после истечения срока', () => {
  const data = windows(16, 16);
  data[0].limited = true;
  const result = opencodeWindows(data, Date.parse(data[0].resetsAt));
  for (const window of result) {
    expect(window.effectivePercent).toBe(100);
    expect(window.waitingForRefresh).toBe(true);
    expect(window.effectiveResetsAt).toBeUndefined();
  }
});
