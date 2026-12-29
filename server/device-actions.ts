import {VirtualDevices,VirtualRoom,type Action} from './virtual-devices';

export type ActionVoice = {signal:AbortSignal; reply:(text:string)=>void; active:()=>boolean};
type Request = Action[] | 'cancel' | 'refuse';

// Only positive imperatives in the closed grammar can produce actions.
// Unparsed clauses (including a negation in either half) invalidate the whole plan.
export function deviceRequest(input:string):Request|undefined {
  const text=input.trim().toLowerCase().replaceAll('ё','е').replace(/\s+/gu,' ').replace(/[.!]$/u,'');
  if (/^(?:отмени|останови|отмена)(?: (?:команду|действие|включение|управление устройствами))?$/.test(text)) return 'cancel';
  if (!/(?:кондиционер|телевизор|на тв(?: |$)|на lg|с мака|с mac)/u.test(text)) return;
  if (!/(?:включ|запуст|покаж|вывед|продолж|перенес|транслиру|охлад|выключ|отмен|постав)/u.test(text)) return;
  if (input.length>240 || /[\r\n]/.test(input)) return 'refuse';
  const clauses=text.replace(/^пожалуйста,? /,'').replace(/,? (?:а то жарко|пожалуйста)$/,'').split(/,? и /);
  if (clauses.length>2) return 'refuse';
  const plan:Action[]=[];
  let inherited='';
  for(const clause of clauses) {
    const verb=/^(включи|запусти|покажи|выведи|продолжи|перенеси) /.exec(clause);
    const command=verb?.[1] ?? inherited;
    const target=clause.slice(verb?.[0].length ?? 0);
    if(!command) return 'refuse';
    if(/^(?:(?:вот )?(?:это|текущее|активное) )?(?:видео|ролик)(?: (?:с мака|с mac|из helium))? на (?:телевизоре?|тв|lg)$/.test(target))
      plan.push('video');
    else if(['включи','запусти'].includes(command) && /^кондиционер(?: на охлаждение)?$/.test(target))
      plan.push('cool');
    else return 'refuse';
    inherited=command;
  }
  return new Set(plan).size===plan.length ? plan : 'refuse';
}

export class DeviceActions {
  private pending?: {peer:object; stop:AbortController};
  private devices:VirtualDevices;
  constructor(){
    const allowed=(process.env.SECRETARY_FAST_ALLOW ?? '').split(',');
    const room=new VirtualRoom();
    room.delayMs.video=process.env.SECRETARY_FAST_SCENARIO==='slow' ? 3500 : 60;
    room.delayMs.cool=40;
    if(process.env.SECRETARY_FAST_SCENARIO==='stale')
      room.helium={id:'demo',seconds:42,active:true,capturedAt:Date.now()-6000};
    this.devices=new VirtualDevices(allowed.every((x):x is Action=>x==='video'||x==='cool') ? allowed : [],room);
  }
  parse(text:string,peer:object){
    const request=deviceRequest(text);
    if(request!=='cancel' || this.pending?.peer===peer) return request;
  }
  cancel(peer?:object){
    if(!peer || peer===this.pending?.peer) this.pending?.stop.abort();
  }
  async execute(request:Request,peer:object,authorized:()=>boolean,lifetime?:AbortSignal) {
    if(request==='refuse') return 'Имитация. Команда неоднозначна или содержит ограничение. Ничего не включено.';
    if(request==='cancel'){
      this.cancel(peer);
      return 'Имитация. Запрошена отмена. Уже выполненные действия не откатываются.';
    }
    if(this.pending) return 'Имитация. Предыдущая проверка ещё идёт. Новую команду не запускал.';
    const stop=new AbortController();
    this.pending={peer,stop};
    const signal=lifetime ? AbortSignal.any([lifetime,stop.signal]) : stop.signal;
    try {
      return await this.devices.run(request,signal,authorized);
    } catch {
      return 'Имитация. Не удалось подтвердить результат. Автоматического повтора не будет.';
    } finally { this.pending=undefined; }
  }
}
