import {PagVoice} from './pag-voice';
import {savedLiveKit} from './saved-livekit';
import {join} from 'node:path';
import type {Providers} from './cascade';
import {VoiceAccount, type Command, type Kind} from './voice-account';
import {llmCatalog, generateCloud, gatewayAnswer} from './cloud-llm';
import {mediaCatalog, openAsr, speakCloud} from './cloud-media';
import {groqModels, groqAsr} from './groq-media';
import {lkToken} from './lk-auth';
import {lkMedia, lkAsr, lkSpeak} from './lk-media';

export class VoiceProviders {
  private accounts;
  constructor(dir:string, busy:()=>boolean, request=fetch, secretsRoot?:string, readonly pag=new PagVoice()) {
    const media=lkMedia();
    this.accounts={
      openai:new VoiceAccount(join(dir,'voice-openai.json'),busy,request),
      groq:new VoiceAccount(join(dir,'voice-groq.json'),busy,request,'groq',{
        asr:groqModels,llm:['llama-3.3-70b-versatile','llama-3.1-8b-instant'],native:[],tts:[],
      }),
      livekit:new VoiceAccount(join(dir,'voice-livekit.json'),busy,request,'livekit',{
        native:['openai/gpt-realtime-2.1','openai/gpt-realtime-2.1-mini'],
        llm:['openai/gpt-5.4-mini','openai/gpt-5.4'],
        asr:media.asr.map(x=>x.id),tts:media.tts.map(x=>x.id),
      },lkToken,secretsRoot ? ()=>savedLiveKit(secretsRoot) : undefined),
    };
  }

  command(cmd:Command) {
    const provider=cmd.provider === undefined ? 'openai' : cmd.provider;
    if(provider!=='openai' && provider!=='groq' && provider!=='livekit') throw Error('Неизвестный провайдер');
    return this.accounts[provider].command(cmd);
  }

  options(kind:Kind) {
    const {openai,groq,livekit}=this.accounts;
    return [...livekit.options(kind),...groq.options(kind),...openai.options(kind)];
  }

  resolve(id:string) {
    return this.accounts.livekit.resolve(id) ?? this.accounts.openai.resolve(id);
  }

  // Match a server-issued ID against this component's current authorization before signing.
  private route(kind:Kind,id:string) {
    for(const provider of ['livekit','groq'] as const) {
      const account=this.accounts[provider];
      if(!account.options(kind).some(o=>o.id===id)) continue;
      const auth=account.resolve(id);
      if(auth) return {...auth,provider};
    }
    if(/^voice-(livekit|groq)\//.test(id)) throw Error('Подключение или модель недоступны');
  }

  readonly cascade:Providers={
    catalog:()=>{
      const {openai,groq,livekit}=this.accounts;
      const media=mediaCatalog(openai), lk=lkMedia();
      function labels(kind:'asr'|'tts') {
        return livekit.options(kind).map(option=>{
          const item=lk[kind].find(x=>x.id===option.name)!;
          return {...item,id:option.id};
        });
      }
      return {
        llm:[...livekit.options('llm'),...groq.options('llm'),...llmCatalog(openai),...this.pag.options()],
        asr:[...labels('asr'),...groq.options('asr'),...media.asr],
        tts:[...labels('tts').filter(x=>'voices' in x),...media.tts],
      };
    },
    openAsr:id=>{
      const auth=this.route('asr',id);
      if(!auth) return openAsr(id,this.accounts.openai);
      return auth.provider==='groq' ? groqAsr(auth.model,auth.key) : lkAsr(auth.model,auth.key);
    },
    speakCloud:(id,...args)=>{
      const auth=this.route('tts',id);
      if(auth) return lkSpeak(auth.model,auth.key,...args);
      return speakCloud(id,...args,this.accounts.openai);
    },
    generateCloud:(id,...args)=>{
      if(id.startsWith('voice-pag/')) return this.pag.generate(id,...args);
      const auth=this.route('llm',id);
      return auth ? gatewayAnswer(auth,...args) : generateCloud(id,...args,this.accounts.openai);
    },
  };
}
