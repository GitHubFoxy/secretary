import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agyTurn, opencodeTurn } from './opencode';

const root = mkdtempSync(join(tmpdir(), 'secretary-acp-'));
const previousPath = process.env.PATH;
process.env.PATH = `${root}:${previousPath}`;
afterAll(() => {
  process.env.PATH = previousPath;
  rmSync(root, { recursive: true, force: true });
});

const chunk = (text: string, messageId?: string) => ({
  sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, messageId,
});
const tool = { sessionUpdate: 'tool_call', toolCallId: '1' };
const completed = { sessionUpdate: 'tool_call_update', toolCallId: '1', status: 'completed' };

for (const [name, turn] of [['opencode', opencodeTurn], ['agy', agyTurn]] as const) {
  writeFileSync(join(root, name), `#!/bin/sh
exec "${process.execPath}" "${join(import.meta.dir, 'test-fixtures/fake-acp.ts')}"
`, { mode: 0o755 });

  async function answer(updates: object[], experimentalMode = true, secretary = true) {
    const events: any[] = [];
    const signal = new AbortController().signal;
    expect(await turn({
      folder: root, model: 'default', reasoning: null, resumeId: 'current',
      secretary, experimentalMode, interrupt: signal, stop: signal,
      onSessionId() {}, onDispatching() {}, onAccepted() {},
      onEvent: event => events.push(event),
    }, JSON.stringify(updates), [])).toBe(true);
    expect(events.filter(event => event.method === 'session/update').map(event => event.params.update)).toEqual(updates);
    return events.find(event => event.type === name + '_result').text;
  }

  test(`${name}: только финальное сообщение текущего запроса`, async () => {
    expect(await answer([chunk('draft'), tool, completed, chunk('fi'), chunk('nal')])).toBe('final');
    expect(await answer([chunk('draft'), tool, chunk('NO_'), chunk('REPLY')])).toBe('NO_REPLY');
    expect(await answer([chunk('draft'), completed])).toBe('');
    expect(await answer([chunk('draft', 'a'), chunk('ok', 'b'), chunk('!', 'b')])).toBe('ok!');
    expect(await answer([chunk('draft'), { sessionUpdate: 'agent_thought_chunk' }, chunk('ok')])).toBe('ok');
  });

  test(`${name}: неоднозначное сообщение не попадает в ответ`, async () => {
    expect(await answer([chunk('draft'), chunk('?', 'b')])).toBe('');
    expect(await answer([chunk('draft', 'a'), tool, chunk('continued', 'a')])).toBe('');
    expect(await answer([chunk('draft'), { sessionUpdate: 'agent_message_chunk', content: { type: 'image' } }])).toBe('');
  });

  test(`${name}: штатный Secretary и другие роли сохраняют весь ответ`, async () => {
    const updates = [chunk('first'), tool, chunk('last')];
    expect(await answer(updates, false)).toBe('firstlast');
    expect(await answer(updates, true, false)).toBe('firstlast');
  });
}
