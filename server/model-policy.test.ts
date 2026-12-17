import { expect, test } from 'bun:test';
import { allowedModel } from './model-policy';

test('allowlist ограничивает только OpenCode, пустая строка не ограничивает', () => {
  expect(allowedModel('opencode', 'provider/a', ' provider/a, provider/b ')).toBe(true);
  expect(allowedModel('opencode', 'provider/ab', 'provider/a')).toBe(false);
  expect(allowedModel('opencode', 'other', ' , ')).toBe(true);
  expect(allowedModel('codex', 'other', 'provider/a')).toBe(true);
  expect(allowedModel('agy', 'gemini-4-neon-high', 'provider/a')).toBe(true);
});
