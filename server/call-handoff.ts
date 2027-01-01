import type {Decision} from './live-bridge';
import type {Submit} from './call-conversation';
import {sensitive} from './sensitive-text';

type Offer = {turn:string;token:string;action:'handoff'|'speak';text:string;accept:()=>void;reject:()=>void};

// A model can propose a turn but never choose its text or authorize execution.
export class CallHandoff {
  private offers:Offer[]=[];
  private closed=false;
  private expiry?:ReturnType<typeof setTimeout>;
  constructor(private event:(event:object)=>void,private submit:Submit,
    private speak:(text:string,id:string)=>void,private destination:string) {}

  request(text:string,id:string,reject:()=>void) {
    this.interrupt();
    this.offer(id,'handoff',text,()=>this.submit(text,id),reject);
  }

  result(text:string,id:string,reject:()=>void=()=>{}) {
    if(this.closed || !text.trim()) return;
    if(sensitive(text) || text.length>2000) {
      reject();
      return this.event({kind:'task',message:'Ответ содержит личные данные или слишком длинный. Откройте чат.'});
    }
    this.offer(id,'speak',text,()=>this.speak(text,id),reject);
  }

  private offer(turn:string,action:Offer['action'],text:string,accept:()=>void,reject:()=>void) {
    if(this.closed || !text.trim()) return;
    if(this.offers.length>=16) {
      reject();
      return this.event({kind:'task',message:'Слишком много запросов. Проверьте чат.'});
    }
    this.offers.push({turn,token:crypto.randomUUID(),action,text,accept,reject});
    if(this.offers.length===1) this.show();
  }

  private show() {
    clearTimeout(this.expiry);
    if(!this.offers.length) return;
    const {action,text,token}=this.offers[0];
    this.expiry=setTimeout(()=>this.decide({token,action:'reject',task:0,text:''}),60000);
    this.event({kind:'proposal',action,text,token,destination:this.destination});
  }

  interrupt(turn?:string) {
    const index=this.offers.findIndex(o=>turn ? o.turn===turn : o.action==='handoff');
    if(index<0) return;
    const [offer]=this.offers.splice(index,1);
    if(!index) {
      this.event({kind:'dismiss',token:offer.token});
      this.show();
    }
    offer.reject();
  }

  decide(cmd:Decision) {
    const offer=this.offers[0];
    if(!offer || cmd.token!==offer.token || (cmd.action!==offer.action && cmd.action!=='reject'))
      throw Error('Запрос уже закрыт или изменился');
    this.offers.shift();
    this.event({kind:'dismiss',token:offer.token});
    this.show();
    if(cmd.action===offer.action) offer.accept();
    else offer.reject();
  }

  close() {
    this.closed=true;
    clearTimeout(this.expiry);
    for(const offer of this.offers.splice(0)) offer.reject();
  }
}
