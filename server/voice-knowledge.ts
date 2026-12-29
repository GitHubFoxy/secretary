import type {VoiceCalls} from './calls';
import type {Sessions} from './sessions';
import {SECRETARY_ID} from './session-id';

// Bind the final transcript to the authenticated socket and the stream that accepted it.
// null delegates once. An empty string consumes a replay or a late callback silently.
export function voiceKnowledge(calls:VoiceCalls,sessions:Sessions,
  cmd:{id:number;callId:string;streamId:string},send:(event:object)=>void) {
  const active = calls.requireActive(cmd,send);
  const stream = {};
  active.knowledgeStream = stream;
  let context = {peer:send};
  let last:string|undefined;
  const route = (text:string,turnId:string):string|null => {
    if (active.lifetime.signal.aborted || active.knowledgeStream!==stream ||
        !active.turnIds.has(turnId) || active.finalized.has(turnId)) return '';
    active.finalized.add(turnId);
    last=turnId;
    return sessions.get(SECRETARY_ID).callKnowledge(context,cmd.callId,turnId,text);
  };
  return Object.assign(route,{cancel(id:string){
    if (last===id) context={peer:send};
  }});
}
