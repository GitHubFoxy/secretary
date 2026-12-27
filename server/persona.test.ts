import { expect, test } from 'bun:test';
import { CALL_PROMPT } from './persona';

test('звонок допускает прямое поручение и требует подтверждения результата', () => {
  expect(CALL_PROMPT).not.toContain('только call_task');
  expect(CALL_PROMPT).toMatch(/напрямую через MCP.*list.*send.*read/);
  expect(CALL_PROMPT).toContain('подтверждение по конкретному запросу');
  expect(CALL_PROMPT).toContain('Не говори «выполнено»');
});
