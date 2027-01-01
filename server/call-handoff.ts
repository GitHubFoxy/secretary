import type {Decision} from './live-bridge';
import type {Submit} from './call-conversation';
import {sensitive} from './voice-context';

type Offer = {token:string;action:'handoff'|'speak';text:string;accept:()=>void};

// A model can propose a turn but never choose its text or authorize its execution.
// Only this stream holds the return address and the one-use consent tokens.
export class CallHandoff {
  private offers:Offer[]=[];
  private closed=false;
  constructor(private event:(event:object)=>void,private submit:Submit,
    private speak:(text:string)=>void,private destination:string) {}

  request(text:string,id:string) {
    this.offer('handoff',text,()=>this.submit(text,id));
  }

  result(text:string) {
    if(this.closed || !text.trim()) return;
    if(sensitive(text) || text.length>2000)
      return this.event({kind:'task',message:'Ответ содержит личные данные или слишком длинный. Откройте чат.'});
    this.offer('speak',text,()=>this.speak(text));
  }

  private offer(action:Offer['action'],text:string,accept:()=>void) {
    if(this.closed || !text.trim()) return;
    if(this.offers.length>=16) return this.event({kind:'task',message:'Слишком много запросов. Проверьте чат.'});
    this.offers.push({token:crypto.randomUUID(),action,text,accept});
    if(this.offers.length===1) this.show();
  }

  private show() {
    if(!this.offers.length) return;
    const {action,text,token}=this.offers[0];
    this.event({kind:'proposal',action,text,token,destination:this.destination});
  }

  decide(cmd:Decision) {
    const offer=this.offers[0];
    if(!offer || cmd.token!==offer.token || (cmd.action!==offer.action && cmd.action!=='reject'))
      throw Error('Запрос уже закрыт или изменился');
    this.offers.shift();
    this.event({kind:'dismiss',token:offer.token});
    this.show();
    if(cmd.action===offer.action) offer.accept();
  }

  close() {
    this.closed=true;
    this.offers=[];
  }
}
