import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { toolEvent } from './tool-events';

const id = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const codex = (item: object, method = 'item/completed') => toolEvent({ method, params: { item } });
const acp = (update: object) => toolEvent({ method: 'session/update', params: { update } });

test('Claude сохраняет порядок блоков и связывает результаты по ID', () => {
  const calls = toolEvent({ type: 'assistant', message: { content: [
    { type: 'thinking', thinking: 'secret' },
    { type: 'tool_use', name: 'mcp__secretary__read', id: 'a' },
    { type: 'tool_use', name: 'secret', id: 'b' },
  ] } });
  expect(calls).toEqual({ kind: 'step', tool: 'mcp__secretary__read', calls: [
    { tool: 'mcp__secretary__read', id: id('claude:a') }, { tool: 'tool', id: id('claude:b') },
  ] });
  expect(toolEvent({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 'b', is_error: true, content: 'secret' },
    { type: 'text', text: 'secret' },
    { type: 'tool_result', tool_use_id: 'a', is_error: false },
    { type: 'tool_result', tool_use_id: 'c' },
  ] } })).toEqual({ kind: 'stepResult', calls: [
    { id: id('claude:b'), status: 'failed' }, { id: id('claude:a'), status: 'ok' }, { id: id('claude:c') },
  ] });
});

test('Codex связывает команду с результатом и сохраняет нулевую длительность', () => {
  const item = { type: 'commandExecution', id: 'a', command: 'echo secret' };
  const expected = { tool: 'Bash', id: id('codex:a') };
  const start = codex(item, 'item/started');
  expect(start).toMatchObject({ kind: 'step', tool: 'Bash', calls: [expected] });
  expect(JSON.stringify(start)).not.toContain('secret');
  expect(codex({ type: item.type, id: 'a', status: 'completed', exitCode: 2, durationMs: 0, aggregatedOutput: 'secret' }))
    .toEqual({ kind: 'stepResult', calls: [{ ...expected, status: 'failed', exitCode: 2, durationMs: 0 }] });
  expect(codex({ type: 'fileChange', status: 'declined' })?.calls).toEqual([{ tool: 'Edit', status: 'cancelled' }]);
  expect(codex({ type: 'fileChange', status: 'unknown', durationMs: -1, exitCode: null })?.calls).toEqual([{ tool: 'Edit' }]);
});

test('Codex MCP скрывает неизвестный сервер и учитывает ошибку инструмента', () => {
  const item = { type: 'mcpToolCall', server: 'parallel', tool: 'web_search' };
  expect(codex(item, 'item/started')?.calls).toEqual([{ tool: 'mcp__parallel__web_search' }]);
  expect(codex({ ...item, server: 'secret', status: 'completed', result: { isError: true, content: 'secret' } })?.calls)
    .toEqual([{ tool: 'tool', status: 'failed' }]);
});

test('OpenCode и agy используют ACP, промежуточные обновления не завершают вызов', () => {
  const update = { sessionUpdate: 'tool_call_update', toolCallId: 'a', rawOutput: 'secret' };
  expect(acp({ ...update, sessionUpdate: 'tool_call', title: 'secret', kind: 'execute' }))
    .toEqual({ kind: 'step', tool: 'execute', calls: [{ id: id('acp:a'), tool: 'execute' }] });
  for (const status of ['pending', 'in_progress', 'unknown']) expect(acp({ ...update, status })).toBeNull();
  for (const [status, expected] of [['completed', 'ok'], ['failed', 'failed'], ['cancelled', 'cancelled']]) {
    expect(acp({ ...update, status })).toEqual({ kind: 'stepResult', calls: [{ id: id('acp:a'), status: expected }] });
  }
});

test('остальные события пропускаются', () => {
  expect(toolEvent(null)).toBeNull();
  expect(toolEvent({ type: 'assistant', message: { content: [null, { type: 'text' }] } })).toBeNull();
  expect(codex({ type: 'agentMessage' })).toBeNull();
  expect(acp({ sessionUpdate: 'agent_message_chunk' })).toBeNull();
});

test('MCP Secretary сохраняет пространство имён, ошибка без имени связывается по ID', () => {
  const item = { type: 'mcpToolCall', id: 'm' };
  const tool = 'mcp__secretary__send';
  expect(codex({ ...item, server: 'secretary', tool: 'send' }, 'item/started'))
    .toEqual({ kind: 'step', tool, calls: [{ tool, id: id('codex:m') }] });
  for (const error of [{ result: { isError: true } }, { isError: true }]) {
    expect(codex({ ...item, status: 'completed', ...error }))
      .toEqual({ kind: 'stepResult', calls: [{ id: id('codex:m'), status: 'failed' }] });
  }
  expect(acp({ sessionUpdate: 'tool_call_update', toolCallId: 'm', status: 'completed',
    rawOutput: { isError: true, content: 'secret' } }))
    .toEqual({ kind: 'stepResult', calls: [{ id: id('acp:m'), status: 'failed' }] });
});
