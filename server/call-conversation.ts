import {localModel} from './call-model.js';
import type {Reading} from './speech';
import {listMarker,speechText} from './speech-text';
import type {VoiceCalls} from './calls';
import type {Sessions} from './sessions';
import {SECRETARY_ID} from './session-id';
import {transcribe} from './voice';
import type {Providers} from './cascade';

type Send=(message:object)=>void;
export type Submit = {
  (text:string,id?:string):void;
  fast?(text:string,id:string):boolean;
  interrupt?(id?:string):void;
};

// Native and Live have no dialogue model between transcription and Secretary.
export function submitFinal(submit:Submit,text:string,id?:string) {
  if (id && submit.fast?.(text,id)) return;
  if (text) submit(text,id);
}
type Reader=(text:string,signal:AbortSignal)=>Reading;

// Piper reads raw Markdown aloud. Keep the saved chat and the next turn's context intact.
function* spokenParts(answer:string) {
  let fence='';
  const plain=answer.split(/\r?\n/).map(line=>{
    const marker=line.trimStart().match(/^(?:```+|~~~+)/)?.[0];
    if(fence) {
      if(marker?.startsWith(fence) && line.trim()===marker) fence='';
      return '';
    }
    if(!marker) return line;
    fence=marker;
    return 'код в чате';
  }).join('\n')
    .replace(/!?\[([^\n\]]+)\]\(https?:\/\/[^\s]+\)/gi,'$1')
    .replace(/https?:\/\/[^\s<>`]+/gi,'ссылка в чате');
  // The generic speech formatter replaces whole tables with a chat pointer.
  const plan=plain.replace(/^[^\n]*\|[^\n]*\n[ \t]*\|?[ \t]*:?-{3,}[^\n]*(?:\n[^\n]*\|[^\n]*)*/gm,
    table=>table.split('\n').filter((_,i)=>i!==1).map(row=>
      row.split('|').map(cell=>cell.trim()).filter(Boolean).join(', ').replace(/([^.!?…:])$/u,'$1.')
    ).join('\n'));
  let text=speechText(plan.replace(/^(?:#{1,6}[ \t]+(.+?)|\*\*(.+?)\*\*)[ \t]*$/gm,
    (_,heading,bold)=> (heading ?? bold).replace(/([^.!?…:])$/u,'$1.')));
  let first=true;
  while(text.length>320) {
    // Start longer reports with one sentence, then amortize Piper startup across paragraphs.
    const window=text.slice(0,321);
    const stops=[...window.matchAll(/[.!?…][»”"]?(?=\s)/gu)];
    const stop=first ? stops.find(m=>!listMarker(window.slice(0,m.index!+1))) : stops.at(-1);
    let cut=stop ? stop.index!+stop[0].length : window.lastIndexOf(' ');
    if(cut<=0) cut=/[\uD800-\uDBFF]/.test(text[319]) ? 319 : 320;
    yield text.slice(0,cut);
    text=text.slice(cut).trimStart();
    first=false;
  }
  if(text) yield text;
}

// Keep the return address in memory only. Normal chat history survives disconnection.
export function conversation(calls:VoiceCalls,sessions:Sessions,cmd:{id:number;callId:string;streamId:string},
  send:Send,reader?:Reader,externalReply?:(text:string,id:string)=>void) {
  const active=calls.requireActive(cmd,send);
  const control=new AbortController();
  const close=()=>control.abort();
  active.lifetime.signal.addEventListener('abort',close,{once:true});
  const event=(data:object)=>{
    if(!control.signal.aborted) send({type:'realtime',callId:cmd.callId,streamId:cmd.streamId,...data});
  };
  let tail=Promise.resolve();
  let playback=new AbortController();
  let current:string|undefined;
  function interrupt(id?:string) {
    if(id!==undefined && current!==id) return;
    playback.abort();
    playback=new AbortController();
    current=undefined;
    tail=Promise.resolve();
  }
  function reply(text:string,turnId?:string,parentTurnId?:string) {
    const signal=AbortSignal.any([control.signal,playback.signal]);
    if(signal.aborted || !text.trim()) return;
    if(turnId) {
      current=turnId;
      event({kind:'secretaryStart',turnId});
    }
    tail=tail.then(async()=>{
      if(signal.aborted) return;
      const id=turnId ?? crypto.randomUUID();
      let sent=false;
      try {
        if(!reader) throw Error();
        for(const chunk of spokenParts(text)) {
          if(signal.aborted) return;
          const deadline=AbortSignal.any([signal,AbortSignal.timeout(20000)]);
          const reading=reader(chunk,deadline);
          const emit=(pcm:Buffer)=>{
            if(deadline.aborted || !pcm.length || pcm.length%2) throw Error();
            for(let i=0;i<pcm.length && !signal.aborted;i+=24000)
              event({kind:'secretaryAudio',turnId:id,parentTurnId,audio:pcm.subarray(i,i+24000).toString('base64')});
            sent=true;
          };
          reading.onPcm?.(emit);
          const pcm=await reading;
          if(!reading.onPcm) emit(pcm);
        }
        if(!sent) throw Error();
      } finally {
        if((sent || turnId) && !signal.aborted) event({kind:'secretaryEnd',turnId:id,parentTurnId});
      }
    }).catch(()=>{
      if(!signal.aborted) event({kind:'task',message:'Не удалось озвучить ответ. Он сохранён в истории.'});
    });
  }
  const submit:Submit=(text,id=crypto.randomUUID())=>{
    if(control.signal.aborted || !text.trim() || /^стоп[.!?…]*$/iu.test(text.trim())) return;
    try {
      const session=sessions.get(SECRETARY_ID);
      // The agent may finish after a new utterance has already replaced playback.
      current=id;
      const generation=playback.signal;
      const localReply=(answer:string)=>{
        if (control.signal.aborted) return;
        if (externalReply) externalReply(answer,id);
        else if (!generation.aborted) reply(answer,undefined,id);
      };
      const target=Object.assign(calls.target(cmd,send),{localReply,signal:control.signal});
      session.send(text, [], { voice: true, speechTarget: target, inputFiles: [], clientMessageId: id, callId: cmd.callId, ownerInput: {peer:send} });
    } catch {event({kind:'task',message:'Не удалось подтвердить отправку. Проверьте историю.'});}
  };
  return {submit,reply,interrupt,close(){active.lifetime.signal.removeEventListener('abort',close);close();}};
}

// The local input uses the same VAD, queue and reply path without a cloud connection.
const local={id:localModel,name:'Secretary · локальная речь',voices:['default']};
export const localInput:Providers={
  catalog:()=>({asr:[local],llm:[local],tts:[local]}),
  openAsr(){
    const frames:Buffer[]=[];
    return {ready:Promise.resolve(),audio(data){frames.push(Buffer.from(data,'base64'));},stop(){frames.length=0;},
      finish(){
        const pcm=Buffer.concat(frames);
        const header=Buffer.from('524946460000000057415645666d74201000000001000100c05d000080bb0000020010006461746100000000','hex');
        header.writeUInt32LE(pcm.length+36,4);
        header.writeUInt32LE(pcm.length,40);
        return transcribe(Buffer.concat([header,pcm]));
      }};
  },
  async generateCloud(){throw Error('Local only');},async speakCloud(){throw Error('Local only');},
};
