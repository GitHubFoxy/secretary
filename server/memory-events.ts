// Claude and ACP send the tool identity and its output in separate frames.
export class MemoryEvents {
  private calls = new Set<string>();
  private values = new Set<string>();
  input = '';

  retrieved(results: {value:string}[]) {
    for (const {value} of results) this.values.add(value);
  }

  get privateInput() { return !!this.input || this.values.size > 0 || this.calls.size > 0; }

  filter(event: any) {
    const update = event.params?.update;
    if (update?.sessionUpdate === 'tool_call' && /memory_search|commitments/i.test(update.title)) {
      this.calls.add(update.toolCallId);
    }
    if (update?.toolCallId && this.calls.has(update.toolCallId)) return;
    // Some ACP clients omit the tool name or send only a result update.
    if (update?.sessionUpdate === 'tool_call_update' && this.values.size) {
      const output = JSON.stringify(update);
      for (const value of this.values) {
        if (output.includes(JSON.stringify(value).slice(1,-1)) || output.includes(JSON.stringify(JSON.stringify(value)).slice(1,-1))) return;
      }
    }
    const blocks = event.message?.content;
    if (Array.isArray(blocks)) {
      for (const block of blocks) {
        if (block?.type === 'tool_use' && ['mcp__secretary__memory_search','mcp__secretary__commitments'].includes(block.name))
          this.calls.add(block.id);
      }
      if (blocks.some(b => b?.type === 'tool_result' && this.calls.has(b.tool_use_id))) return;
    }
    const item = event.params?.item;
    if (item?.type === 'mcpToolCall' && ['memory_search','commitments'].includes(item.tool)) {
      return;
    }
    if (!this.privateInput) return event;
    // A terminal Codex frame may contain the entire list of completed items.
    return JSON.parse(JSON.stringify(event, (_, value) => {
      if (value?.type === 'mcpToolCall' && ['memory_search','commitments'].includes(value.tool)) return undefined;
      if (this.input && typeof value === 'string') return value.replaceAll(this.input, '');
      return value;
    }));
  }
}
