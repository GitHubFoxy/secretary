import { parseAndroid } from './android-command.js';
import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import type { LiveChat } from './live-chat';

type Args = Record<string,unknown>;
type Dispatcher = {
  readonly androidRegistration?:string;
  schemas(): {name:string; description:string; inputSchema:any}[];
  execute(name:string,args:Args):Promise<unknown>;
};

const allowed = new Set(['list','send','read','stop','memory_search','auto_skill','recall','schedule_list','schedule_add','schedule_remove',
  'note_list','note_get','note_save','send_file','camera_frame','android_action']);
const labels = {
  pending:'Подтверждения отправки пока нет. Не повторяйте запрос автоматически.',
  queued:'Сообщение в очереди. Исполнитель ещё не подтвердил приём.',
  accepted:'Исполнитель принял сообщение. Выполнение пока не подтверждено.',
  blocked:'Исполнитель сообщил о препятствии. Поручение не выполнено.',
  failed:'При выполнении произошла ошибка.',
  cancelled:'Поручение отменено. Ранее совершённые действия могли сохраниться.',
  reported:'Получен ответ специалиста. Успех самого действия не подтверждён.',
  succeeded:'Действие подтверждено.',
  uncertain:'Нет подтверждения доставки. Повторно не отправляю.',
  denied:'Сообщение не отправлено. Адресат недоступен.',
};
type Receipt = {key:string; target:number; status:keyof typeof labels};
const hash = (text:string)=>createHash('sha256').update(text).digest('hex');

export class VoiceTools {
  constructor(private db:Database, private chat:LiveChat, private dispatcher:Dispatcher,
    private display:(value:string)=>void) {}

  schemas() {
    const tools = this.dispatcher.schemas().filter(t=>allowed.has(t.name)).map(tool=>{
      if (tool.name === 'android_action') {
        const {action,target} = tool.inputSchema.properties;
        return {...tool,description:'Подтвердите действие на устройстве звонка.',inputSchema:{
          type:'object',required:['action','target'],additionalProperties:false,
          properties:{action:{...action,enum:action.enum.filter((a:string)=>a!=='capabilities')},target},
        }};
      }
      if (tool.name !== 'send' && tool.name !== 'read') return tool;
      const {properties,...schema} = tool.inputSchema;
      if (tool.name === 'send') return {...tool,inputSchema:{...schema,required:['id','message'],
        properties:{id:properties.id,message:properties.message}}};
      if (tool.name==='auto_skill') return {...tool,inputSchema:{...schema,required:['text']}};
      const {raw,...visible} = properties;
      return {...tool,inputSchema:{...schema,properties:visible}};
    });
    return [...tools,{name:'delivery',description:'Проверить отправку последнего сообщения',
      inputSchema:{type:'object',properties:{id:{type:'integer',description:'Номер специалиста'}},required:[]}}];
  }

  get androidRegistration() { return this.dispatcher.androidRegistration; }

  suggest(text:string) {
    const android = parseAndroid(text);
    if (android && this.dispatcher.schemas().some(t=>t.name==='android_action'))
      return {name:'android_action',args:android};
    const threads = this.chat.threads().filter(t=>t.id!==1);
    const numbers = [...text.matchAll(/(?:#|№)\s*(\d+)/g)].map(m=>Number(m[1]));
    const targets = threads.filter(t=>numbers.includes(t.id) || text.toLowerCase().includes(t.name.toLowerCase()));
    const args = targets.length===1 ? {id:targets[0].id} : {};
    if (/отправил[аи]?\s*(?:ли|уже|\?|$)|доставлен|дошло|передал[аи]?\s*\?/iu.test(text))
      return {name:'delivery',args};
    if (/напиши|передай|отправь|сообщи/iu.test(text) && (targets.length || numbers.length))
      return {name:'send',args:{...args,message:text}};
    if (/список специалистов|кто доступен/iu.test(text)) return {name:'list',args:{}};
    if (/покажи расписание/iu.test(text)) return {name:'schedule_list',args:{}};
    if (/покажи заметки/iu.test(text)) return {name:'note_list',args:{}};
    const memory = text.match(/(?:найди в памяти|что ты помнишь о)\s+(.+)/iu);
    if (memory) return {name:'memory_search',args:{query:memory[1]}};
    if (/^сводка выполненных/iu.test(text)) return {name:'auto_skill',args:{text}};
    if (/вспомни/iu.test(text)) return {name:'recall',args:{query:text.replace(/вспомни/iu,'').trim()}};
    if (/сделай снимок|кадр с камеры/iu.test(text)) return {name:'camera_frame',args:{}};
    if (targets.length===1 && /прочитай|покажи переписку/iu.test(text)) return {name:'read',args};
  }

  private delivery(target?:number,key?:string) {
    const row = this.db.query<Receipt,[number|null,number|null,string|null,string|null]>(
      'SELECT key,target,status FROM voice_operations WHERE target IS NOT NULL AND (? IS NULL OR target=?) AND (? IS NULL OR key=?) ORDER BY rowid DESC LIMIT 1'
    ).get(target??null,target??null,key??null,key??null);
    if (!row) return 'Нет квитанции об отправке.';
    return 'Адресат №'+row.target+'. '+labels[row.status];
  }

  async execute(id:string,name:string,args:Args,registration?:string) {
    if (!id || !args || typeof args!=='object' || Array.isArray(args)) throw new Error('Проверьте параметры');
    const schema = this.schemas().find(t=>t.name===name)?.inputSchema;
    if (!schema || Object.keys(args).some(k=>!Object.hasOwn(schema.properties,k)) ||
        schema.required.some((k:string)=>args[k]===undefined)) throw new Error('Недоступная команда или параметры');
    if (name==='android_action' && Object.entries(args).some(([k,v])=>!schema.properties[k].enum.includes(v)))
      throw new Error('Проверьте действие и приложение');
    if (args.id !== undefined && ['delivery','send','read','stop'].includes(name) &&
        (!Number.isSafeInteger(args.id) || Number(args.id)<1)) throw new Error('Проверьте номер');
    if (name==='delivery') return this.delivery(args.id as number|undefined);
    if (args.raw || args.immediate || args.clientMessageId) throw new Error('Недоступный параметр');
    const target = name==='send' ? args.id as number : null;
    if (name==='send' && !target) throw new Error('Выберите существующего специалиста');
    const key = hash(id);
    const intent = hash(JSON.stringify([name,Object.entries(args).sort(([a],[b])=>a.localeCompare(b))]));
    const uuid = crypto.randomUUID();
    const previous = this.db.query<{intent:string;status:string},[string]>(
      'SELECT intent,status FROM voice_operations WHERE key=?').get(key);
    if (previous) {
      if (previous.intent!==intent) throw new Error('Запрос уже использован для другого действия');
      return target ? this.delivery(target,key) : 'Запрос уже зарегистрирован. Повтор исключён.';
    }
    this.db.transaction(()=>{
      if (!this.chat.claim(id)) throw new Error('Запрос уже зарегистрирован');
      this.db.query("INSERT INTO voice_operations(key,intent,client_id,target,status) VALUES(?,?,?,?,'pending')")
        .run(key,intent,uuid,target);
    })();
    const mark = (status:string)=>this.db.query("UPDATE voice_operations SET status=? WHERE key=? AND status='pending'").run(status,key);
    if (['send','stop','read'].includes(name) && !this.chat.threads().some(t=>t.id===args.id && t.id!==1)) {
      mark('denied');
      return labels.denied;
    }
    try {
      if (name==='android_action') {
        if (!registration || registration!==this.dispatcher.androidRegistration) {
          mark('blocked');
          return 'Разрешение Android отсутствует или изменилось. Действие не выполнялось. Повторите команду после включения.';
        }
        // AndroidActions checks the same registration at dispatch, alongside device permissions.
        args = {...args,registration};
      }
      const result = await this.dispatcher.execute(name,target ? {...args,clientMessageId:uuid} : args);
      if (target) {
        const receipt = this.db.query('SELECT 1 FROM message_receipts WHERE id=? AND session_id=?').get(uuid,target);
        mark(receipt?'queued':'uncertain');
        return this.delivery(target,key);
      }
      if (name==='android_action') {
        const status = (result as {status?:string})?.status;
        const outcome = status==='verified' ? 'succeeded' : status==='blocked' ? 'blocked' : 'uncertain';
        mark(outcome);
        this.display(JSON.stringify({action:args.action,target:args.target,result},null,2));
        if (outcome==='succeeded') return labels.succeeded;
        return outcome==='blocked' ? 'Действие на Android заблокировано.' : 'Результат действия на Android неизвестен. Повторять не буду.';
      }
      mark('reported');
      // Keep returned notes, files, raw text and paths on the authenticated device.
      if (name==='auto_skill' && !result) return 'Нет подходящего одобренного навыка.';
      this.display((JSON.stringify(result??{},null,2)).slice(0,16000));
      if (name==='stop') return 'Команда остановки принята. Фактическое завершение надо проверить.';
      return 'Получен ответ инструмента. Подробности на экране.';
    } catch {
      mark('uncertain');
      return target ? this.delivery(target,key) : 'Нет подтверждения действия. Проверьте в чате.';
    }
  }
}
