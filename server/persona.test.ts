import { expect, test } from 'bun:test';
import { CALL_PROMPT } from './persona';

test('звонок допускает прямое поручение и требует подтверждения результата', () => {
  expect(CALL_PROMPT).not.toContain('только call_task');
  expect(CALL_PROMPT).toMatch(/напрямую через MCP.*list.*send.*read/);
  expect(CALL_PROMPT).toContain('подтверждение по конкретному запросу');
  expect(CALL_PROMPT).toContain('Не говори «выполнено»');
});

test('правила выдачи владельцу действуют для всех ролей и голосового режима', async () => {
  const { SECRETARY_PROMPT, SPECIALIST_PROMPT, VOICE_PROMPT, FILE_OUTPUT, GROUP_PROMPT } = await import('./persona');
  for (const prompt of [SECRETARY_PROMPT, SPECIALIST_PROMPT, VOICE_PROMPT, FILE_OUTPUT, GROUP_PROMPT]) {
    expect(prompt).toMatch(/Никогда не отправляй владельцу CSV/);
    expect(prompt).toMatch(/ingest.*\.md.*GitHub.*Не публикуй личные данные/);
  }
});
