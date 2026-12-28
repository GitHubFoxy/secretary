import type {VoiceCalls} from './calls';
import type {Sessions} from './sessions';
import {SECRETARY_ID} from './session-id';
import {transcribe} from './voice';
import type {Providers} from './cascade';

type Send=(message:object)=>void;
export type Submit=(text:string,id?:string)=>void;
type Reader=(text:string,signal:AbortSignal)=>Promise<Buffer>;

// Keep the return address in memory only. Normal chat history survives disconnection.
export function conversation(calls:VoiceCalls,sessions:Sessions,cmd:{id:number;callId:string;streamId:string},
  send:Send,reader?:Reader) {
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
      for(const chunk of text.match(/[\s\S]{1,320}(?=\s|$)|[\s\S]{1,320}/gu) ?? []) {
        if(control.signal.aborted) return;
        const signal=AbortSignal.any([control.signal,AbortSignal.timeout(20000)]);
        const pcm=await reader(chunk,signal);
        if(signal.aborted || !pcm.length) throw Error();
        for(let i=0;i<pcm.length;i+=24000)
          event({kind:'secretaryAudio',turnId:id,audio:pcm.subarray(i,i+24000).toString('base64')});
      }
      event({kind:'secretaryEnd',turnId:id});
    }).catch(()=>event({kind:'task',message:'Не удалось озвучить ответ. Он сохранён в истории.'}));
  }
  const submit:Submit=(text,id=crypto.randomUUID())=>{
    if(control.signal.aborted || !text.trim() || /^стоп[.!?…]*$/iu.test(text.trim())) return;
    try {
      const session=sessions.get(SECRETARY_ID);
      const target=Object.assign(calls.target(cmd,send),{localReply:reply,signal:control.signal});
      session.send(text,[],false,true,target,[],id,cmd.callId,false,true);
    } catch {event({kind:'task',message:'Не удалось подтвердить отправку. Проверьте историю.'});}
  };
  return {submit,close(){active.lifetime.signal.removeEventListener('abort',close);close();}};
}

// The local input uses the same VAD, queue and reply path without a cloud connection.
export const localModel='secretary-local';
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
