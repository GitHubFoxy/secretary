import { expect, test } from 'bun:test';
import { HARNESSES, isHarness, selectHarnesses } from './harnesses';
import { allowedModel } from './model-policy';

test('штатный набор — четыре harness, Hosted-фильтр их отбирает', () => {
  expect(HARNESSES).toEqual(['claude', 'codex', 'opencode', 'agy']);
  expect(selectHarnesses('')).toEqual(['claude', 'codex', 'opencode', 'agy']);
  expect(selectHarnesses('opencode')).toEqual(['opencode']);
  expect(selectHarnesses(' agy , codex ')).toEqual(['codex', 'agy']);
  expect(selectHarnesses('unknown')).toEqual([]);
  expect(isHarness('agy')).toBe(true);
  expect(isHarness('other')).toBe(false);
  expect(allowedModel('agy', 'gemini-4-neon-high', 'only/opencode')).toBe(true);
  expect(allowedModel('opencode', 'only/other', 'only/opencode')).toBe(false);
});
