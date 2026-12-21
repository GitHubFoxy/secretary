import { expect, test } from 'bun:test';
import { ordered, hasRateLimit } from './call-order.js';

test('приоритет отбора не затрагивает другие шлюзы и не меняет каталог', () => {
  const other = 'openrouter/openai/gpt-oss-120b';
  const oss = 'vercel/openai/gpt-oss-120b';
  const gemini = 'google/gemini-3.5-flash-lite';
  const catalog = [other, 'local', oss, gemini].map(id => ({id}));
  expect(ordered('llm', catalog).map(m => m.id)).toEqual([gemini, oss, other, 'local']);
  expect(catalog[0].id).toBe(other);
  expect(hasRateLimit(other)).toBe(false);
  expect(hasRateLimit(oss)).toBe(true);
});

test('прямой голос сохраняет только переданные модели с их голосами', () => {
  const live = {id:'openai/gpt-live-1', voices:['cedar']};
  const mini = {id:'openai/gpt-realtime-mini', voices:['ash']};
  expect(ordered('direct', [mini, live])).toEqual([live, mini]);
});
