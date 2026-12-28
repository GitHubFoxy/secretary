import {homedir} from 'node:os';
import {readFileSync} from 'node:fs';
import {voiceEnv, voiceKeyFile} from './voice-env';
import {complete, type CloudRequest} from './cloud-llm';
import type {Providers} from './cascade';

// The Host pins the HTTPS endpoint independently of OpenCode and the browser.
export class PagVoice {
  private models = new Set<string>();
  constructor(private base = voiceEnv.SECRETARY_PAG_BASE_URL, private home = homedir(),
    private request:CloudRequest = fetch) {}

  private connection() {
    try {
      if (!this.base || !/^https:\/\/[a-z0-9.-]+(:\d+)?\/v1$/.test(this.base)) return;
      const config = JSON.parse(readFileSync(this.home+'/.config/opencode/opencode.json','utf8')).providers.pag;
      const path = this.home+'/pag/cpa/secrets/client.key';
      if (config.settings.baseURL !== this.base || config.settings.apiKey !== '{file:'+path+'}') return;
      const key = voiceKeyFile(path);
      if (!key) return;
      const compatible = Object.keys(config.models).filter(id=>{
        const c = config.models[id]?.capabilities;
        return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id) && id!==key &&
          c?.tools===true && Array.isArray(c.input) && c.input.includes('text') && Array.isArray(c.output) && c.output.includes('text');
      });
      return {key,compatible};
    } catch { return; }
  }

  async refresh() { await this.discover(); }

  private async discover() {
    const auth = this.connection();
    const available = new Set<string>();
    if (auth) {
      try {
        const response = await this.request(this.base+'/models',{
          method:'GET', redirect:'error', signal:AbortSignal.timeout(3000),
          headers:{Authorization:'Bearer '+auth.key},
        });
        if (response.status===200 && !response.redirected) {
          const {data} = await response.json();
          const ids = new Set(data.map((m:{id:string})=>m.id));
          for (const id of auth.compatible) if (ids.has(id)) available.add(id);
        }
      } catch { /* The other providers stay available. */ }
    }
    this.models = available;
    return auth;
  }

  options() {
    return Array.from(this.models,name=>({name,id:'voice-pag/'+name}));
  }

  generate:Providers['generateCloud'] = async (id,messages,signal,onText) => {
    signal.throwIfAborted();
    const model = id.slice('voice-pag/'.length);
    if (!this.models.has(model) || id!=='voice-pag/'+model) throw Error('Модель PAG недоступна');
    const auth = await this.discover();
    if (!auth?.compatible.includes(model) || !this.models.has(model)) throw Error('Модель PAG недоступна');
    return complete(this.request,{url:new URL(this.base+'/chat/completions'),key:auth.key,model},messages,signal,onText);
  };
}
