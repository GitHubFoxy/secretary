import type { FactAccess } from './fact-access';
import type { Memory } from './memory';
import { salutation } from './voice-command';
import { sensitive } from './voice-context';

export type Peer = (message:object)=>void;
type Previous = {text:string; callId?:string; until:number; epoch:number};
type Edit = {token:string; scope:string; epoch:number; key:string; version:number; value?:string;
  until:number; callId?:string; reply?:(text:string)=>void; signal?:AbortSignal};

function parse(input:string) {
  const text=input.trim().replace(salutation,'').replace(/[.!?…]+$/u,'').trim();
  const suffix=/(?:[,;.!—]\s*|\s+)(?:и\s+)?(?:пожалуйста[, ]+)?запомни(?:\s+это)?(?:[, ]+пожалуйста)?$/iu.exec(text);
  if (suffix) {
    const body=text.slice(0,suffix.index).trim();
    if (/(?:^|[\s,])не$/iu.test(body)) return;
    if (body && !/^запомни(?=$|[\s,:])/iu.test(body)) {
      if (/\?\s*$/u.test(input) || /^(?:как |переведи |объясни |он сказал|она сказала|в отч[её]те |цитата|пример:|\[)/iu.test(body)) return;
      return {action:'save',body};
    }
  }
  const m=/^(запомни|сохрани в памяти|покажи (?:мою )?память|покажи[,]? что (?:ты )?запомнил|покажи (?:факты|записи) из памяти|что ты помнишь обо мне|забудь|удали из памяти|поправь в памяти|исправь в памяти|поправь(?= это на )|исправь(?= это на )|измени в памяти|отмени изменение памяти)(?=$|[\s,:])[, :]*(.*)$/isu.exec(text);
  if(!m) return;
  const action=/^отмени/iu.test(m[1])?'cancel':/^(покажи|что)/iu.test(m[1])?'show':
    /^(забудь|удали)/iu.test(m[1])?'forget':/^(исправь|поправь|измени)/iu.test(m[1])?'edit':'save';
  return {action,body:m[2].trim()};
}
export const memoryRequest=(text:string)=>!!parse(text);

function safe(text:string) {
  return !!text && [...text].length<=300 && !sensitive(text) &&
    !/[\p{Cc}\p{Cf}«»"“”`<>]|^\[|(?:парол|секрет|токен|api.key|bearer |password|ключ доступа|код подтверждения)/iu.test(text);
}

const norm=(s:string)=>s.normalize('NFC').toLowerCase().replaceAll('ё','е');
const ttl=120000;

// Only direct input from the authenticated UI. No MCP mutation tool, transcript lookup or disk draft.
export class OwnerMemory {
  private previous=new WeakMap<Peer,Previous>();
  private latest=new WeakMap<Peer,{key:string;version:number;until:number;callId?:string}>();
  private edits=new WeakMap<Peer,Edit>();
  constructor(private access:FactAccess) {}

  rememberInput(peer:Peer,text:string,callId?:string) {
    this.previous.delete(peer);
    this.latest.delete(peer);
    if(safe(text) && !memoryRequest(text)) this.previous.set(peer,{
      text,callId,until:Date.now()+ttl,epoch:this.access.afterEvent(1),
    });
  }

  preview(peer:Peer,text:string,callId?:string,reply?:(text:string)=>void,signal?:AbortSignal) {
    const cmd=parse(text);
    if(!cmd) return;
    return this.prepare(peer,text,cmd,callId,reply,signal);
  }

  // Text selected in chat is data. Never interpret it as a command, key or reference.
  selected(peer:Peer,input:unknown) {
    if(typeof input!=='string' || !safe(input.trim())) throw Error('Выберите один короткий факт без цитат и секретов.');
    return this.prepare(peer,input,{action:'literal',body:input.trim()});
  }

  private prepare(peer:Peer,text:string,cmd:{action:string;body:string},callId?:string,reply?:(text:string)=>void,signal?:AbortSignal) {
    const previous=this.previous.get(peer);
    this.previous.delete(peer);
    const pending=this.edits.get(peer);
    this.edits.delete(peer);
    const notice=(message:string)=>({message});
    if(cmd.action==='cancel') return notice(pending?'Изменение отменено.':'Нет ожидающего изменения.');
    const {scope,epoch,facts}=this.access.ownerFacts();
    if(cmd.action==='show') {
      this.latest.delete(peer);
      if(cmd.body || /[«»"“”`<>\n]/u.test(text)) return notice('Чтобы увидеть записи, скажите «Покажи память».');
      return {message:facts.length?'Показываю записи на экране.':'В памяти пока нет записей.',
        rows:facts.map(({key,value})=>({key,value}))};
    }
    const clarify=()=>({clarify:true,message:'Что именно запомнить? Выберите нужное сообщение в чате или уточните правило.'});
    const literal=cmd.action==='literal';
    let body=literal ? cmd.body : cmd.body.replace(/^что\s+/iu,'');
    const recent=this.latest.get(peer);
    if(!literal && cmd.action!=='save' && /^это(?=$|\s)/iu.test(body)) {
      if(!recent || recent.callId!==callId || recent.until<Date.now() ||
        !facts.some(f=>f.key===recent.key && f.version===recent.version))
        return notice('Уточните название записи. Скажите «Покажи память».');
      body=body.replace(/^это/iu,()=>recent.key);
    }
    if(cmd.action==='save' && /^(?:это|это навсегда|мо[её] последнее сообщение)$/iu.test(body)) {
      if(!previous || previous.callId!==callId || previous.epoch!==this.access.afterEvent(1) || previous.until<Date.now())
        return clarify();
      body=previous.text;
    }
    if ((cmd.action==='save' || literal) && (!body ||
        /^(?:(?:вот |именно )?(?:это|так|вот так|что|пожалуйста)|(?:(?:мо[её]|тво[её]|мой|твой) )?(?:предыдущ\p{L}+|последн\p{L}+) (?:сообщение|реплику|ответ|просьбу))$/iu.test(body) ||
        /(?:^|\s)(?:делай|делать|повторяй|повторять|поступай|говори|пиши)\s+(?:так|это|этого)(?=$|[\s,.!])/iu.test(body)))
      return clarify();
    if(!safe(body) || /^(?:что|это|всё|все|всё подряд)$/iu.test(body) || /[«»"“”`<>\r\n]/u.test(text)) return notice('Нужен один факт без цитат, секретов и вложений.');
    const pair=literal ? null : /^(.+?)\s*(?::(?!\d)|=)\s*(.+)$/u.exec(body) ??
      (cmd.action==='edit' ? /^(.+?)\s+на\s+(.+)$/iu.exec(body) : null);
    const edit=cmd.action==='edit', forget=cmd.action==='forget';
    if(edit && !pair) return notice('Например, «Поправь в памяти цвет на синий».');
    const named=pair && (edit || /[:=]/.test(body)) && !forget;
    // Never leave an obsolete personal value in the indexed key after correction.
    let key=(named ? pair[1] : body).trim();
    if(!named && (literal || cmd.action==='save')) {
      const keys=new Set(facts.map(f=>norm(f.key)));
      let i=1;
      while(keys.has('факт '+i)) i++;
      key='Факт '+i;
    }
    const value=forget ? undefined : (named ? pair[2] : body).trim();
    if(!key || [...key].length>60 || value==='') return notice('Укажите короткую тему, например «Запомни цвет: синий».');
    const matches=facts.filter(f=>norm(f.key)===norm(key) || (forget && norm(f.value)===norm(key)));
    if(matches.length>1) return notice('Есть несколько похожих названий. Скажите «Покажи память» и уточните название записи.');
    const current=matches[0];
    if(!current && (edit || forget)) return notice('Не нашёл эту тему. Скажите «Покажи память», чтобы проверить название.');
    if(value && facts.some(f=>norm(f.value)===norm(value))) return notice('Такой факт уже есть в памяти.');
    const token=crypto.randomUUID();
    this.edits.set(peer,{token,scope,epoch,key:current?.key ?? key,version:current?.version ?? 0,value,
      until:Date.now()+ttl,callId,signal,reply});
    return {token,key:current?.key ?? key,value,old:current?.value,message:'Проверьте запись на экране. Изменение ждёт подтверждения.'};
  }

  decide(peer:Peer,token:string,confirm:boolean,markdown:Memory) {
    const edit=this.edits.get(peer);
    if(!edit || edit.token!==token || edit.until<Date.now() || edit.signal?.aborted || typeof confirm!=='boolean')
      throw Error('Запрос устарел. Повторите команду.');
    const {scope,epoch,key,value,version}=edit;
    let message='Изменение отменено.';
    if(confirm) {
      const now=this.access.ownerFacts();
      if(now.scope!==scope || now.epoch!==epoch ||
        (now.facts.find(f=>norm(f.key)===norm(key))?.version ?? 0)!==version ||
        (value && now.facts.some(f=>norm(f.value)===norm(value))))
        throw Error('Память изменилась. Проверьте записи и повторите команду.');
      if(value===undefined) this.access.forget({id:1,scope,key,version});
      else this.access.save({id:1,scope,epoch,key,value,version},markdown);
      const saved=this.access.ownerFacts().facts.find(f=>f.key===key);
      if(saved) this.latest.set(peer,{key,version:saved.version,callId:edit.callId,until:Date.now()+ttl});
      else this.latest.delete(peer);
      message=value===undefined?'Запись удалена из памяти.':version?'Запись обновлена.':'Запомнил.';
    }
    this.edits.delete(peer);
    edit.reply?.(message);
    return {message};
  }
}
