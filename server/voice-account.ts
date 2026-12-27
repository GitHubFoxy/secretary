import {lstatSync, readFileSync, writeFileSync, renameSync, rmSync, mkdirSync} from 'node:fs';
import {dirname} from 'node:path';

export const nativeTranscription = 'gpt-4o-mini-transcribe';
export const supported = {
  native: ['gpt-realtime', 'gpt-realtime-mini'],
  asr: ['gpt-4o-transcribe', nativeTranscription],
  llm: ['gpt-4.1-2025-04-14', 'gpt-4.1-mini-2025-04-14', 'gpt-4.1-nano-2025-04-14', 'gpt-4o-mini-2024-07-18'],
  tts: ['gpt-4o-mini-tts', 'tts-1'],
};
export type Kind = keyof typeof supported;
export type Provider = 'openai'|'groq'|'livekit';
type Models = Record<Kind,string[]>;
type State = {key:string; secret?:string; revision:string; account:string; models:string[]};
export type Command = {id:number; provider?:Provider; secret?:string; action:string; revision?:string; key?:string};
function validKey(provider:Provider,key:unknown,secret?:unknown): key is string {
  if(typeof key !== 'string') return false;
  if(provider==='livekit') return /^API[a-zA-Z0-9_-]{8,128}$/.test(key) &&
    typeof secret==='string' && /^[a-zA-Z0-9_+-]{24,256}$/.test(secret);
  return provider==='groq' ? /^gsk_[a-zA-Z0-9_-]{16,512}$/.test(key) : /^sk-[A-Za-z0-9_-]{16,512}$/.test(key);
}
const empty = ():State => ({key:'',revision:crypto.randomUUID(),account:'',models:[]});

export class VoiceAccount {
  private state = empty();

  constructor(private file:string, private busy:()=>boolean,
    private request:(url:string, options:RequestInit)=>Promise<Response> = fetch,
    readonly provider:Provider = 'openai', private catalog:Models = supported,
    private sign?:(key:string,secret:string,kind:Kind)=>string) {
    try {
      const stat = lstatSync(file,{throwIfNoEntry:false});
      if (!stat) return;
      if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o077)) throw Error();
      const saved = JSON.parse(readFileSync(file,'utf8'));
      if (!validKey(provider,saved.key,saved.secret) || !/^[a-f0-9-]{36}$/.test(saved.account) || !Array.isArray(saved.models)) return;
      this.state = {...empty(), key:saved.key, secret:saved.secret, account:saved.account, models:this.allowed().filter(id=>provider==='livekit'||saved.models.includes(id))};
    } catch { console.warn('Не удалось загрузить подключение голосового API'); }
  }

  private allowed() { return Object.values(this.catalog).flat(); }

  status() {
    const {key,revision,models}=this.state;
    const local = this.provider==='livekit';
    return {configured:!!key, connected:!!key && !local, catalog:local?'static':'provider', revision, models:[...models]};
  }

  // Bind saved selections to one authorization. Never reuse them with another billing account.
  private route(model:string) { return 'voice-'+this.provider+'/' + this.state.account + '/' + model; }

  options(kind:keyof typeof supported) {
    if (this.provider==='openai' && kind === 'native' && !this.state.models.includes(nativeTranscription)) return [];
    return this.catalog[kind].filter(name=>this.state.models.includes(name)).map(name=>({id:this.route(name),name}));
  }

  resolve(id:string) {
    const model = this.state.models.find(name=>this.route(name) === id);
    if (!model) return;
    if (this.provider!=='livekit') return {model,key:this.state.key};
    const kind = (Object.keys(this.catalog) as Kind[]).find(k=>this.catalog[k].includes(model));
    if (kind && this.sign && this.state.secret) return {model,key:this.sign(this.state.key,this.state.secret,kind)};
  }

  private async discover(key:string) {
    if(this.provider==='livekit') return this.allowed();
    const groq = this.provider==='groq';
    const name=groq?'Groq':'OpenAI';
    let response:Response;
    try {
      response = await this.request(groq?'https://api.groq.com/openai/v1/models':'https://api.openai.com/v1/models',{
        redirect:'error', signal:AbortSignal.timeout(9000), headers:{Authorization:'Bearer '+key},
      });
      if (response.status === 200) {
        const {data} = await response.json();
        if (!Array.isArray(data)) throw Error();
        const ids = new Set(data.filter(row=>row?.active!==false).map(row=>row?.id));
        return this.allowed().filter(id=>ids.has(id));
      }
      await response.body?.cancel();
    } catch { throw Error('Не удалось проверить список моделей '+name); }
    throw Error(name+' не предоставил список моделей, HTTP '+response.status);
  }

  async command({id,action,revision,key,secret}:Command) {
    if (id !== 1) throw Error('Только для Secretary');
    if (action === 'status') return this.status();
    const check = () => {
      if (this.busy()) throw Error('Сначала завершите звонок');
      if (revision !== this.state.revision) throw Error('Подключение изменилось. Обновите настройки.');
    };
    check();
    const next = empty();
    if (action === 'connect' || action === 'refresh') {
      const token = action === 'refresh' ? this.state.key : key;
      if (this.provider==='livekit') next.secret=action==='refresh' ? this.state.secret : secret;
      if (!validKey(this.provider,token,next.secret)) throw Error('Проверьте данные подключения');
      next.models = await this.discover(token);
      next.key = token;
      next.account = action === 'refresh' ? this.state.account : crypto.randomUUID();
    } else if (action !== 'disconnect') throw Error('Неизвестное действие');
    check();
    const tmp = this.file + '.' + next.revision;
    try {
      mkdirSync(dirname(this.file),{recursive:true,mode:0o700});
      writeFileSync(tmp,JSON.stringify(next),{flag:'wx',mode:0o600});
      renameSync(tmp,this.file);
    } catch {
      try { rmSync(tmp,{force:true}); } catch {}
      throw Error('Не удалось сохранить подключение на Host');
    }
    this.state = next;
    return this.status();
  }
}
