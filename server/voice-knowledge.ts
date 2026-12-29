import type {VoiceCalls} from './calls';
import {SECRETARY_ID} from './session-id';

type Send = (event:object)=>void;
export type VoiceActions = {interrupted?:boolean; pending?:()=>void; end?:()=>void; signal:AbortSignal; reply:(text:string,lifetime?:AbortSignal)=>void; active:()=>boolean};
type VoiceSession = {
  callKnowledge(context:{peer:Send},callId:string,id:string,text:string,actions?:VoiceActions):string|null;
};

// Bind the final transcript to the authenticated socket and the stream that accepted it.
// null delegates once. An empty string consumes a replay or an asynchronous action.
export function voiceKnowledge(calls:VoiceCalls,sessions:{get(id:number):VoiceSession},
  cmd:{id:number;callId:string;streamId:string},send:Send,speak?:(text:string,id:string,lifetime?:AbortSignal)=>void) {
  const active = calls.requireActive(cmd,send);
  const stream = new AbortController();
  if (active.knowledgeStream instanceof AbortController) active.knowledgeStream.abort();
  active.knowledgeStream = stream;
  const lifetime = AbortSignal.any([active.lifetime.signal,stream.signal]);
  let context = {peer:send};
  let last:string|undefined;
  let pending:AbortController|undefined;
  // A new microphone turn interrupts before its transcript arrives.
  let interrupted=false, running=false;

  function cancel(id?:string) {
    if (id!==undefined && last!==id) return;
    // A new microphone turn preserves completed answers for follow-up questions.
    if (pending || id!==undefined) context={peer:send};
    if(running) interrupted=true;
    running=false;
    pending?.abort();
    pending=undefined;
  }

  const route = (text:string,turnId:string):string|null => {
    if (lifetime.aborted || active.knowledgeStream!==stream ||
        !active.turnIds.has(turnId) || active.finalized.has(turnId)) return '';
    active.finalized.add(turnId);
    cancel();
    last=turnId;
    const previous=interrupted;
    interrupted=false;
    const session=sessions.get(SECRETARY_ID);
    if (!speak || !text.trim()) return session.callKnowledge(context,cmd.callId,turnId,text);

    const action=new AbortController();
    pending=action;
    const signal=AbortSignal.any([lifetime,action.signal]);
    const current=()=>!signal.aborted && pending===action && active.knowledgeStream===stream &&
      active.turnIds.has(turnId);
    // Only the deferred branch may speak through this callback.
    let accepted=false;
    const reply=(answer:string,access?:AbortSignal)=>{
      if (!accepted || !current() || !answer.trim()) return;
      running=false;
      pending=undefined;
      speak(answer,turnId,access);
    };
    try {
      const status=(kind:string)=>{
        if(current()) send({type:'realtime',kind,callId:cmd.callId,streamId:cmd.streamId,turnId});
      };
      const result=session.callKnowledge(context,cmd.callId,turnId,text,{signal,active:current,reply,
        interrupted:previous,
        pending:()=>{running=true;status('devicePending');},
        end:()=>{if(current()){running=false;status('secretaryEnd');pending=undefined;}}});
      accepted=result==='';
      if (!accepted && pending===action) pending=undefined;
      return result;
    } catch (error) {
      cancel(turnId);
      throw error;
    }
  };
  return Object.assign(route,{cancel,close(){
    stream.abort();
    if (active.knowledgeStream===stream) active.knowledgeStream=undefined;
  }});
}
