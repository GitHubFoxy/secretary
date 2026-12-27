// Protocol allowlist, independent of presentation and tool labels.
export function textEvent(e:any):boolean {
  if(!e || e.parent_tool_use_id || e.tool_use_id || e.tool_use_result || e.stop_reason==='tool_use' || e.error) return false;
  const usage=e.usage?.server_tool_use ?? e.message?.usage?.server_tool_use;
  if(usage && Object.values(usage).some(count=>count!==0)) return false;
  const item=(i:any)=>['agentMessage','userMessage','reasoning'].includes(i?.type);
  if(e.method){
    const p=e.params;
    if(e.type || p?.item && !item(p.item)) return false;
    if(e.method==='remoteControl/status/changed') return p?.status==='disabled';
    if(e.method==='session/update'){
      const u=p?.update;
      if(['agent_message_chunk','agent_thought_chunk','user_message_chunk'].includes(u?.sessionUpdate))
        return u.content?.type==='text' && typeof u.content.text==='string';
      return ['available_commands_update','current_mode_update','config_option_update','session_info_update','usage_update'].includes(u?.sessionUpdate);
    }
    if(['item/started','item/completed'].includes(e.method)) return item(p?.item);
    if(['turn/started','turn/completed'].includes(e.method))
      return !!p?.turn && (e.method!=='turn/completed'||p.turn.status==='completed') && !p.turn.error && (!p?.turn?.items || Array.isArray(p.turn.items) && p.turn.items.every(item));
    return ['thread/started','thread/status/changed','thread/tokenUsage/updated','thread/name/updated',
      'account/rateLimits/updated','account/updated','serverRequest/resolved','warning','configWarning',
      'item/agentMessage/delta','item/reasoning/summaryTextDelta','item/reasoning/summaryPartAdded',
      'item/reasoning/textDelta'].includes(e.method);
  }
  if(e.type==='assistant' || e.type==='user'){
    const blocks=e.message?.content;
    return e.message?.stop_reason!=='tool_use' && Array.isArray(blocks) && blocks.every((b:any)=>['text','thinking','redacted_thinking'].includes(b?.type));
  }
  if(e.type==='system') return ['init','status'].includes(e.subtype);
  if(e.type==='result') return !e.is_error && (!e.subtype || e.subtype==='success');
  if(e.type==='opencode_result') return !e.stopReason || e.stopReason==='end_turn';
  return e.type==='rate_limit_event';
}
