import {lstatSync, readFileSync, writeFileSync, renameSync, rmSync, mkdirSync} from 'node:fs';
import {dirname} from 'node:path';

export const nativeTranscription = 'gpt-4o-mini-transcribe';
export const supported = {
  native: ['gpt-realtime', 'gpt-realtime-mini'],
  asr: ['gpt-4o-transcribe', nativeTranscription],
  llm: ['gpt-4.1-2025-04-14', 'gpt-4.1-mini-2025-04-14', 'gpt-4.1-nano-2025-04-14', 'gpt-4o-mini-2024-07-18'],
  tts: ['gpt-4o-mini-tts', 'tts-1'],
};
const allowed = Object.values(supported).flat();
type State = {key:string; revision:string; account:string; models:string[]};
type Command = {id:number; action:string; revision?:string; key?:string};
const validKey = (key:unknown): key is string => typeof key === 'string' && /^sk-[A-Za-z0-9_-]{16,512}$/.test(key);
const empty = ():State => ({key:'',revision:crypto.randomUUID(),account:'',models:[]});

export class VoiceAccount {
  private state = empty();

  constructor(private file:string, private busy:()=>boolean,
    private request:(url:string, options:RequestInit)=>Promise<Response> = fetch) {
    try {
      const stat = lstatSync(file,{throwIfNoEntry:false});
      if (!stat) return;
      if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o077)) throw Error();
      const saved = JSON.parse(readFileSync(file,'utf8'));
      if (!validKey(saved.key) || !/^[a-f0-9-]{36}$/.test(saved.account) || !Array.isArray(saved.models)) return;
      this.state = {...empty(), key:saved.key, account:saved.account, models:allowed.filter(id=>saved.models.includes(id))};
    } catch { console.warn('Не удалось загрузить подключение голосового API'); }
  }

  status() {
    const {key,revision,models}=this.state;
    return {connected:!!key, revision, models:[...models]};
  }

  // Bind saved selections to one authorization. Never reuse them with another billing account.
  private route(model:string) { return 'voice-openai/' + this.state.account + '/' + model; }

  options(kind:keyof typeof supported) {
    if (kind === 'native' && !this.state.models.includes(nativeTranscription)) return [];
    return supported[kind].filter(name=>this.state.models.includes(name)).map(name=>({id:this.route(name),name}));
  }

  resolve(id:string) {
    const model = this.state.models.find(name=>this.route(name) === id);
    if (model) return {model,key:this.state.key};
  }

  private async discover(key:string) {
    let response:Response;
    try {
      response = await this.request('https://api.openai.com/v1/models',{
        redirect:'error', signal:AbortSignal.timeout(9000), headers:{Authorization:'Bearer '+key},
      });
      if (response.status === 200) {
        const {data} = await response.json();
        if (!Array.isArray(data)) throw Error();
        const ids = new Set(data.map(row=>row?.id));
        return allowed.filter(id=>ids.has(id));
      }
      await response.body?.cancel();
    } catch { throw Error('Не удалось проверить список моделей OpenAI'); }
    throw Error('OpenAI не предоставил список моделей, HTTP '+response.status);
  }

  async command({id,action,revision,key}:Command) {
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
      if (!validKey(token)) throw Error('Нужен ключ OpenAI API');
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
