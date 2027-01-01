// One authenticated WebSocket, one generation. Never transfer outstanding work
// or a local grant across reconnects. Only booleans cross the probe boundary.
export class DesktopLink {
  readonly session=crypto.randomUUID();
  private pending?:{id:string; stop:boolean; finish:(ok:boolean)=>void};
  private stopped=false;
  constructor(private allowed:boolean,private write:(frame:object)=>void,
              private audit:(event:string)=>void,private changed:()=>void){}

  status(){
    return {session:this.session,capability:'workspaceProbe',allowed:this.allowed&&!this.stopped};
  }

  request(session:unknown,stop:boolean){
    if(session!==this.session||this.stopped)throw Error('Подключение устарело');
    if(!stop&&!this.allowed){
      this.audit('denied');
      throw Error('Разрешите проверку локально на компьютере');
    }
    if(this.pending){
      if(!stop||this.pending.stop)throw Error('Дождитесь подтверждения компьютера');
      this.pending.finish(false);
    }
    const id=crypto.randomUUID();
    const action=stop?'stop':'probe';
    this.audit(action);
    return new Promise<{confirmed:true}>((resolve,reject)=>{
      const finish=(ok:boolean)=>{
        if(this.pending?.id!==id)return;
        clearTimeout(timer);
        this.pending=undefined;
        this.audit(action+(ok?'Confirmed':'Unconfirmed'));
        if(ok)resolve({confirmed:true});
        else reject(Error('Нет подтверждения от компьютера'));
      };
      const timer=setTimeout(()=>finish(false),5000);
      this.pending={id,stop,finish};
      this.write({type:stop?'desktopStop':'desktopProbe',requestId:id});
    });
  }

  receive(msg:any){
    if(msg.type==='desktopAccess' && typeof msg.allowed==='boolean'){
      if(this.allowed!==msg.allowed){
        this.allowed=msg.allowed;
        if(!this.allowed&&!this.pending?.stop)this.pending?.finish(false);
        this.audit(this.allowed?'allowed':'denied');
        this.changed();
      }
      return;
    }
    const pending=this.pending;
    if(!pending||msg.type!=='desktopResult'||msg.requestId!==pending.id)return;
    const ok=msg.ok===true && (pending.stop||this.allowed);
    if(pending.stop&&ok)this.stopped=true;
    pending.finish(ok);
  }

  close(){
    this.stopped=true;
    this.pending?.finish(false);
    this.audit('disconnected');
  }
}
