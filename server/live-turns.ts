import {pcmBytes,repeatedTurn} from './cascade';
import {TRANSCRIPTION_PROMPT} from './persona';
import {submitFinal,type Submit} from './call-conversation';

type Turn={id:string;frames:Buffer[];size:number;committed:boolean};
type Send=(event:object)=>void;

// Continuous Live deltas have no reliable cross-provider utterance identifier.
// Stream one microphone turn per socket. Only the client commit permits finalization.
export class LiveTurns {
  private socket?:WebSocket;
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
    if(this.closed || repeatedTurn(this.ids,id)) return;
    const frame=pcmBytes(data);
    if(frame.length<240) throw Error('Недопустимый размер звука');
    let turn=this.pending.at(-1);
    if(!turn || turn.committed){
      if(this.pending.length>=4 || this.ids.size>=120) throw Error('Превышен лимит реплик');
      this.submit.interrupt?.();
      turn={id,frames:[],size:0,committed:false};
      this.pending.push(turn);
    }
    if(turn.id!==id) throw Error('Другая реплика');
    if(turn.size+frame.length>48000*60) throw Error('Недопустимый размер звука');
    turn.frames.push(frame);
    turn.size+=frame.length;
    this.next();
  }
  commit(id:string){
    if(this.closed || repeatedTurn(this.ids,id)) return;
    const turn=this.pending.at(-1);
    if(!turn || id!==turn.id || turn.size<4800) throw Error('Не удалось принять реплику');
    this.ids.add(id);
    turn.committed=true;
  }
  private next(){
    const turn=this.pending[0];
    if(this.closed || this.socket || !turn || turn.size<4800) return;
    const {id,frames}=turn;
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
      if(turn.committed && offset===turn.size && (quiet>=250 || (text.trim() && quiet>=100))){
        this.pending.shift();
        this.socket=undefined;
        try{ws.close();}catch{}
        if(text.trim()){
          submitFinal(this.submit,text.trim(),id);
          // A newer microphone turn may already be queued while Live drains this one.
          if(this.pending.length) this.submit.interrupt?.(id);
        }
        else this.event({kind:'task',message:'Не удалось распознать речь.'});
        this.event({kind:'done',turnId:id});
        this.next();
        return;
      }
      // Never pad a temporary gap while the microphone is still open.
      if(turn.committed || turn.size-offset>=960){
        const frame=Buffer.alloc(960);
        let used=0;
        while(frames.length && used<frame.length){
          const chunk=frames[0];
          const n=chunk.copy(frame,used);
          if(n===chunk.length) frames.shift();
          else frames[0]=chunk.subarray(n);
          used+=n;
        }
        offset+=used;
        if(!used) quiet++;
        write({type:'session.input_audio.append',audio:frame.toString('base64')});
      }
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
  cancel(_ms:number,id?:string){
    if(!id || this.closed) return;
    this.submit.interrupt?.(id);
    const index=this.pending.findIndex(turn=>turn.id===id);
    if(index<0) return;
    this.ids.add(id);
    this.pending.splice(index,1);
    if(index===0){
      clearTimeout(this.timer);
      const socket=this.socket;
      this.socket=undefined;
      socket?.close();
      this.next();
    }
  }
  decision(){throw Error('Нет ожидающего подтверждения');}
  close(message?:string){
    if(this.closed)return;
    this.closed=true;
    clearTimeout(this.timer);
    const socket=this.socket;
    this.socket=undefined;
    this.pending=[];
    this.release();
    try{socket?.close();}catch{}
    if(message)this.event({kind:'error',closed:true,message});
  }
}
