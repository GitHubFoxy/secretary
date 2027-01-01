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
    if (update?.sessionUpdate === 'tool_call' && /memory_search|memory_propose|commitments/i.test(update.title)) {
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
        if (block?.type === 'tool_use' && ['mcp__secretary__memory_propose','mcp__secretary__memory_search','mcp__secretary__commitments'].includes(block.name))
          this.calls.add(block.id);
      }
      if (blocks.some(b => b?.type === 'tool_use' && b.name==='mcp__secretary__memory_propose')) return;
      if (blocks.some(b => b?.type === 'tool_result' && this.calls.has(b.tool_use_id))) return;
    }
    const item = event.params?.item;
    if (item?.type === 'mcpToolCall' && ['memory_search','memory_propose','commitments'].includes(item.tool)) {
      return;
    }
    if (!this.privateInput && !event.params?.turn?.items) return event;
    // Diagnostic text may contain even a partial quotation. Never persist it.
    const message = 'Ошибка исполнителя при работе с памятью';
    if (event.is_error) return {type:'result',is_error:true,result:message};
    if (event.type === 'error') return {type:'error',message};
    if (event.method === 'error') return {method:'error',params:{
      willRetry:event.params?.willRetry===true,error:{message},
    }};
    if (event.method === 'turn/completed' && event.params?.turn?.error)
      return {method:'turn/completed',params:{turn:{status:'failed',error:{message}}}};
    const retry=update?._meta?.['opencode/retry'];
    if (retry) {
      const time=Date.parse(retry.nextRetryAt);
      return {method:'session/update',params:{update:{_meta:{'opencode/retry':{
        attempt:Number.isSafeInteger(retry.attempt)?retry.attempt:null,
        nextRetryAt:Number.isFinite(time)?new Date(time).toISOString():null,
      }}}}};
    }
    // A terminal Codex frame may contain the entire list of completed items.
    return JSON.parse(JSON.stringify(event, (_, value) => {
      if (value?.type === 'mcpToolCall' && ['memory_search','memory_propose','commitments'].includes(value.tool)) return undefined;
      if (typeof value !== 'string') return value;
      if (this.input) value = value.replaceAll(this.input, '');
      return value;
    }));
  }
}
