import { test, expect } from 'bun:test';
import { cacheHistory, activityStatus, groupSteps, progressEnabled, saveProgress } from './activity-status.js';

const step = {kind:'step', key:'a', cursor:4, tool:'mcp__secretary__send', summary:'secret'};
const thought = {kind:'thinking', cursor:3, text:'secret'};
const answer = {kind:'agent', cursor:5, text:'готово'};

test('делегирование, ответ и отчёт не оставляют активную группу', () => {
  for (const end of [answer, {kind:'report'}, {kind:'cancelled'}, {kind:'error'}]) {
    const items = groupSteps([thought, step, end], true, true);
    expect(items[0].steps).toEqual(['Отправка сообщения агенту']);
    expect(items[0].live).toBeFalsy();
    expect(items[1]).toBe(end);
    expect(JSON.stringify(items)).not.toContain('secret');
  }
  expect(activityStatus([step, answer])).toBe('');
});

test('NO_REPLY, отключение сети и начало следующего хода не оживляют прежние шаги', () => {
  expect(groupSteps([step], true, true, 2)[0].live).toBe(true);
  expect(groupSteps([step], true, false)[0].live).toBeFalsy();
  expect(groupSteps([step], true, true, 6)[0].live).toBeFalsy();
  expect(groupSteps([thought, {kind:'writing'}], true, false)).toEqual([]);
  expect(groupSteps([step, answer, step], false, true)).toEqual([answer]);
  expect(activityStatus([thought, {kind:'writing'}])).toBe('Готовлю ответ…');
});

test('настройка сохраняет оба значения независимо от режима ответа', () => {
  const storage = globalThis.localStorage;
  const data = new Map();
  globalThis.localStorage = {getItem:k => data.get(k), setItem:(k,v) => data.set(k,v)};
  try {
    expect(progressEnabled()).toBe(true);
    for (const value of [false,true]) {
      expect(saveProgress(value)).toBe(true);
      expect(progressEnabled()).toBe(value);
    }
    expect([...data.keys()]).toEqual(['secretary-show-progress']);
  } finally { globalThis.localStorage = storage; }
});

test('после делегирования подготовка ответа завершает активный шаг', () => {
  const events = [step, {kind:'writing', cursor:5}];
  expect(groupSteps(events, true, true, 2)[0].live).toBeFalsy();
  expect(activityStatus(events, 2)).toBe('Готовлю ответ…');
  expect(groupSteps([...events, {...step, cursor:6}], true, true, 2).at(-1).live).toBe(true);
});

test('старый кэш и новые события не сохраняют рассуждения, параметры и неизвестные имена', () => {
  const cleaned = cacheHistory([thought, step, {...step, cursor:5, tool:'secret'}, answer]);
  expect(cleaned).toEqual([
    {kind:'step', cursor:4, tool:step.tool},
    {kind:'step', cursor:5, tool:'tool'},
    answer,
  ]);
  expect(cacheHistory(cleaned)).toEqual(cleaned);
});
