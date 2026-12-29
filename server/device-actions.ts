import type {ProtocolDevices} from './protocol-devices';
import {VirtualDevices,VirtualRoom,type Action} from './virtual-devices';

import type {Database} from 'bun:sqlite';
import {writeEvent} from './database';
import {flushReplies} from './replies';
import {SECRETARY_ID} from './session-id';

// A receipt is durable, the simulated room is not. Never retry a write on startup.
export function recoverDevices(db:Database) {
  if(!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pending_device_actions'").get()) return;
  for(const [id,callId] of db.query('SELECT id,call_id FROM pending_device_actions').values() as [string,string|null][]) {
    const cursor=writeEvent(db,SECRETARY_ID,{type:'owner_reply',knowledge:true,callId:callId??undefined,
      actionId:id,text:'Проверка устройств прервана перезапуском. Результат неизвестен. Команду не повторял.'});
    if(!callId) flushReplies(db,{cursor,sessionId:SECRETARY_ID,seen:false});
  }
  db.run('DELETE FROM pending_device_actions');
}

type Request = Action[] | 'cancel' | 'refuse' | 'interrupted';

// Only positive imperatives in the closed grammar can produce actions.
// Unparsed clauses (including a negation in either half) invalidate the whole plan.
export function deviceRequest(input:string):Request|undefined {
  const text=input.trim().toLowerCase().replaceAll('ё','е').replace(/\s+/gu,' ').replace(/[.!]$/u,'');
  if (/^(?:отмени|останови|отмена)(?: (?:команду|действие|включение|управление устройствами))?$/.test(text)) return 'cancel';
  if (!/(?:кондиционер|телевизор|на тв(?: |$)|на lg|с ?мака|с mac)/u.test(text)) return;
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
    if(/^(?:(?:вот )?(?:это|текущее|активное) )?(?:видео|ролик)(?: (?:с ?мака|с mac|из helium))? на (?:телевизоре?|тв|lg)$/.test(target))
      plan.push('video');
    else if(['включи','запусти'].includes(command) && /^кондиционер(?: на охлаждение)?$/.test(target))
      plan.push('cool');
    else return 'refuse';
    inherited=command;
  }
  return new Set(plan).size===plan.length ? plan : 'refuse';
}

export function virtualRoom() {
  const room=new VirtualRoom();
  room.delayMs.video=process.env.SECRETARY_FAST_SCENARIO==='slow' ? 3500 : 60;
  room.delayMs.cool=40;
  if(process.env.SECRETARY_FAST_SCENARIO==='stale')
    room.helium={id:'demo',seconds:42,active:true,capturedAt:Date.now()-6000};
  return room;
}

export class DeviceActions {
  private pending?: {peer:object; callId?:string; stop:AbortController};
  private devices:VirtualDevices|ProtocolDevices;
  private prefix:string;
  private lastCall=new WeakMap<object,{callId:string; result:Promise<string>}>();
  constructor(real?:ProtocolDevices){
    this.prefix=real ? '' : 'Имитация. ';
    if(real){ this.devices=real; return; }
    const allowed=(process.env.SECRETARY_FAST_ALLOW ?? '').split(',');
    this.devices=new VirtualDevices(allowed.every((x):x is Action=>x==='video'||x==='cool') ? allowed : [],virtualRoom());
  }
  parse(text:string,peer:object,callId?:string,interrupted=false){
    const request=deviceRequest(text);
    if(request!=='cancel') return request;
    if(interrupted) return 'interrupted';
    if(this.pending?.peer===peer && this.pending.callId===callId) return request;
  }
  cancel(peer?:object){
    if(!peer || peer===this.pending?.peer) this.pending?.stop.abort();
  }
  async execute(request:Request,peer:object,authorized:()=>boolean,lifetime?:AbortSignal,callId?:string) {
    if(request==='interrupted'){
      const previous=this.lastCall.get(peer);
      this.lastCall.delete(peer);
      return previous && previous.callId===callId ? previous.result : this.prefix+'Результат отмены не подтверждён.';
    }
    if(request==='refuse') return this.prefix+'Команда неоднозначна или содержит ограничение. Ничего не включено.';
    if(request==='cancel'){
      this.cancel(peer);
      return this.prefix+'Запрошена отмена. Уже выполненные действия не откатываются.';
    }
    if(this.pending) return this.prefix+'Предыдущая проверка ещё идёт. Новую команду не запускал.';
    const stop=new AbortController();
    this.pending={peer,stop,callId};
    const signal=lifetime ? AbortSignal.any([lifetime,stop.signal]) : stop.signal;
    try {
      const result=this.devices.run(request,signal,authorized);
      if(callId) this.lastCall.set(peer,{callId,result});
      return await result;
    } catch {
      return this.prefix+'Не удалось подтвердить результат. Автоматического повтора не будет.';
    } finally { this.pending=undefined; }
  }
}
