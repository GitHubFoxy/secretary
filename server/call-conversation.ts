import {localModel} from './call-model.js';
import {speechText} from './speech-text';
import type {VoiceCalls} from './calls';
import type {Sessions} from './sessions';
import {SECRETARY_ID} from './session-id';
import {transcribe} from './voice';
import type {Providers} from './cascade';

type Send=(message:object)=>void;
export type Submit=(text:string,id?:string)=>void;
type Reader=(text:string,signal:AbortSignal)=>Promise<Buffer>;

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
  let text=speechText(plain.replace(/^(?:#{1,6}[ \t]+(.+?)|\*\*(.+?)\*\*)[ \t]*$/gm,
    (_,heading,bold)=> (heading ?? bold).replace(/([^.!?…:])$/u,'$1.')));
  let first=true;
  while(text.length>320) {
    // Start longer reports with one sentence, then amortize Piper startup across paragraphs.
    const window=text.slice(0,321);
    const stops=[...window.matchAll(/[.!?…][»”"]?(?=\s)/gu)];
    const stop=first ? stops[0] : stops.at(-1);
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
  function reply(text:string) {
    if(control.signal.aborted || !text.trim()) return;
    tail=tail.then(async()=>{
      if(control.signal.aborted) return;
      if(!reader) throw Error();
      const id=crypto.randomUUID();
      let sent=false;
      try {
        for(const chunk of spokenParts(text)) {
          if(control.signal.aborted) return;
          const signal=AbortSignal.any([control.signal,AbortSignal.timeout(20000)]);
          const pcm=await reader(chunk,signal);
          if(signal.aborted || !pcm.length) throw Error();
          for(let i=0;i<pcm.length;i+=24000)
            event({kind:'secretaryAudio',turnId:id,audio:pcm.subarray(i,i+24000).toString('base64')});
          sent=true;
        }
      } finally {
        if(sent) event({kind:'secretaryEnd',turnId:id});
      }
    }).catch(()=>event({kind:'task',message:'Не удалось озвучить ответ. Он сохранён в истории.'}));
  }
  const submit:Submit=(text,id=crypto.randomUUID())=>{
    if(control.signal.aborted || !text.trim() || /^стоп[.!?…]*$/iu.test(text.trim())) return;
    try {
      const session=sessions.get(SECRETARY_ID);
      const target=Object.assign(calls.target(cmd,send),{localReply:externalReply ? (answer:string)=>{if(!control.signal.aborted) externalReply(answer,id);} : reply,signal:control.signal});
      session.send(text,[],false,true,target,[],id,cmd.callId,false,{peer:send});
    } catch {event({kind:'task',message:'Не удалось подтвердить отправку. Проверьте историю.'});}
  };
  return {submit,close(){active.lifetime.signal.removeEventListener('abort',close);close();}};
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
