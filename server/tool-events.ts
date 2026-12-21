import { createHash } from 'node:crypto';
import { toolAction } from './tool-action.js';
import { publicTool } from './tool-label.js';

export type Call = {
  tool?: string;
  id?: string;
  status?: 'ok' | 'failed' | 'cancelled';
  exitCode?: number;
  durationMs?: number;
  action?: string;
};

type ToolEvent = { kind: 'step'; tool: string; calls: Call[] } | { kind: 'stepResult'; calls: Call[] };

function call(adapter: 'claude' | 'codex' | 'acp', id: unknown, name?: unknown, input?: unknown): Call {
  const result: Call = {};
  if (typeof id === 'string' && id.trim()) {
    result.id = createHash('sha256').update(adapter + ':' + id).digest('hex').slice(0, 16);
  }
  if (name != null || input != null) {
    result.tool = publicTool(name);
    if (input != null) {
      const action = toolAction(result.tool, input);
      if (action !== undefined) result.action = action;
    }
  }
  return result;
}

function finish(result: Call, source: any) {
  const { status, exitCode, durationMs } = source;
  if (Number.isSafeInteger(exitCode)) result.exitCode = exitCode;
  if (Number.isFinite(durationMs) && durationMs >= 0) result.durationMs = durationMs;
  if (status === 'cancelled' || status === 'canceled' || status === 'declined') result.status = 'cancelled';
  else if (status === 'failed' || source.error || source.isError === true ||
           source.result?.isError === true || source.rawOutput?.isError === true ||
           (result.exitCode !== undefined && result.exitCode !== 0)) result.status = 'failed';
  else if (status === 'completed' || result.exitCode === 0) result.status = 'ok';
}

export function toolEvent(event: any): ToolEvent | null {
  const blocks = event?.message?.content;
  if (Array.isArray(blocks) && (event.type === 'assistant' || event.type === 'user')) {
    const start = event.type === 'assistant';
    const calls: Call[] = [];
    for (const block of blocks) {
      if (start && block?.type === 'tool_use') {
        calls.push(call('claude', block.id, block.name ?? 'tool', block.input));
      } else if (!start && block?.type === 'tool_result') {
        const result = call('claude', block.tool_use_id);
        if (typeof block.is_error === 'boolean') result.status = block.is_error ? 'failed' : 'ok';
        calls.push(result);
      }
    }
    if (!calls.length) return null;
    return start ? { kind: 'step', tool: calls[0].tool!, calls } : { kind: 'stepResult', calls };
  }

  if (event?.method === 'item/started' || event?.method === 'item/completed') {
    const start = event.method === 'item/started';
    const item = event.params?.item;
    let result: Call;
    switch (item?.type) {
      case 'commandExecution':
        result = call('codex', item.id, 'Bash', typeof item.command === 'string' ? item : undefined);
        break;
      case 'fileChange':
        result = call('codex', item.id, 'Edit', item.changes);
        break;
      case 'mcpToolCall':
        result = call('codex', item.id, typeof item.server === 'string' && item.server && typeof item.tool === 'string'
          ? `mcp__${item.server}__${item.tool}` : item.tool ?? (start ? 'tool' : undefined), item.arguments);
        break;
      default:
        return null;
    }
    if (start) return { kind: 'step', tool: result.tool!, calls: [result] };
    finish(result, item);
    return { kind: 'stepResult', calls: [result] };
  }

  if (event?.method === 'session/update') {
    const update = event.params?.update;
    const start = update?.sessionUpdate === 'tool_call';
    if (!start && update?.sessionUpdate !== 'tool_call_update') return null;
    const name = update.name ?? update.kind ?? (start ? 'tool' : undefined);
    const result = call('acp', update.toolCallId, name, update.rawInput);
    finish(result, update);
    if (!start && !result.status) return null;
    return start ? { kind: 'step', tool: result.tool!, calls: [result] } : { kind: 'stepResult', calls: [result] };
  }
  return null;
}
