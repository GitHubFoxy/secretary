import {pcmBytes,repeatedTurn} from './cascade';
import {TRANSCRIPTION_PROMPT} from './persona';
import type {Submit} from './call-conversation';

type Turn={id:string;pcm:Buffer};
type Send=(event:object)=>void;

// Continuous Live deltas have no reliable cross-provider utterance identifier.
// A socket sees exactly one committed microphone turn. Never replay a failed turn.
export class LiveTurns {
  private socket?:WebSocket;
  private frames:Buffer[]=[];
  private size=0;
  private input?:string;
  private pending:Turn[]=[];
  private timer?:ReturnType<typeof setTimeout>;
  private closed=false;
  constructor(readonly send:Send,readonly callId:string,readonly streamId:string,
    private ids:Set<string>,private model:string,private connect:()=>WebSocket,
    private submit:Submit,private release:()=>void){}

  private event(data:object){
    this.send({type:'realtime',callId:this.callId,streamId:this.streamId,...data});
  }
  audio(data:string,id:string){
    if(repeatedTurn(this.ids,id)) return;
    if(this.input && this.input!==id) throw Error('Другая реплика');
    const frame=pcmBytes(data);
    if(frame.length<240 || this.size+frame.length>48000*60) throw Error('Недопустимый размер звука');
    this.input=id;
    this.frames.push(frame);
    this.size+=frame.length;
  }
  commit(id:string){
    if(repeatedTurn(this.ids,id)) return;
    if(id!==this.input || this.size<4800 || this.pending.length>=3 || this.ids.size>=120)
      throw Error('Не удалось принять реплику');
    this.ids.add(id);
    this.pending.push({id,pcm:Buffer.concat(this.frames)});
    this.frames=[];
    this.size=0;
    this.input=undefined;
    this.next();
  }
  private next(){
    if(this.closed || this.socket || !this.pending.length) return;
    const {id,pcm}=this.pending.shift()!;
    let ws:WebSocket;
    try{ws=this.socket=this.connect();}catch{this.close('Не удалось подключить Live');return;}
    const deadline=performance.now()+80000;
    let text='',offset=0,started=false,quiet=0;
    const fail=()=>{if(this.socket===ws)this.close('Ошибка распознавания Live. Автоповтора не будет.');};
    const write=(event:object)=>{
      if(this.socket!==ws)return;
      try{
        if(ws.readyState!==1 || ws.bufferedAmount>256000) return fail();
        ws.send(JSON.stringify(event));
      }catch{fail();}
    };
    const tick=()=>{
      if(performance.now()>deadline)return fail();
      if(this.socket!==ws)return;
      if(offset>=pcm.length && (quiet>=250 || (text.trim() && quiet>=100))){
        this.socket=undefined;
        try{ws.close();}catch{}
        if(text.trim()) this.submit(text.trim(),id);
        else this.event({kind:'task',message:'Не удалось распознать речь.'});
        this.event({kind:'done',turnId:id});
        this.next();
        return;
      }
      const frame=Buffer.alloc(960);
      if(offset<pcm.length) offset+=pcm.copy(frame,0,offset,offset+960);
      else quiet++;
      write({type:'session.input_audio.append',audio:frame.toString('base64')});
      if(this.socket===ws)this.timer=setTimeout(tick,20);
    };
    this.timer=setTimeout(fail,15000);
    // Gemini uses an internal adapter event. GPT-Live still requires client delegation on the wire.
    ws.onopen=()=>write(this.model==='google/gemini-live-1'
      ? {type:'transcription.start'}
      : {type:'session.start',session:{model:this.model,store:false,delegation:{type:'client'},
          audio:{format:{type:'audio/pcm',rate:24000}},instructions:TRANSCRIPTION_PROMPT}});
    ws.onclose=ws.onerror=fail;
    ws.onmessage=({data})=>{
      if(this.socket!==ws)return;
      try{
        if(typeof data!=='string'||data.length>2000000)return fail();
        const e=JSON.parse(data);
        if(e.type==='error'||e.type==='session.closed')return fail();
        if(e.type==='session.started' && !started){
          started=true;
          clearTimeout(this.timer);
          tick();
        }else if(started && e.type==='session.input_transcript.delta' && typeof e.delta==='string'){
          if(text.length+e.delta.length>4000)return fail();
          text+=e.delta;
          if(e.delta.trim())quiet=0;
        }
      }catch{fail();}
    };
  }
  progress(){}
  played(){}
  cancel(){} // Barge-in stops playback, never reassigns an already committed turn.
  decision(){throw Error('Нет ожидающего подтверждения');}
  close(message?:string){
    if(this.closed)return;
    this.closed=true;
    clearTimeout(this.timer);
    const socket=this.socket;
    this.socket=undefined;
    this.pending=[];
    this.frames=[];
    this.release();
    try{socket?.close();}catch{}
    if(message)this.event({kind:'error',closed:true,message});
  }
}
