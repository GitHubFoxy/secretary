import {test,expect} from 'bun:test';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {VoiceProviders} from './voice-providers';
import {Cascade} from './cascade';
import {PagVoice} from './pag-voice';

const base='https://gateway.invalid/v1';
const key='synthetic-key', id='voice-pag/alpha';
function fixture() {
  const home=mkdtempSync(tmpdir()+'/pag-');
  const path=home+'/pag/cpa/secrets/client.key';
  mkdirSync(home+'/pag/cpa/secrets',{recursive:true});
  mkdirSync(home+'/.config/opencode',{recursive:true});
  writeFileSync(path,key,{mode:0o600});
  const capabilities={tools:true,input:['text'],output:['text']};
  function config(baseURL=base) {
    const pag={settings:{baseURL,apiKey:'{file:'+path+'}'},models:{
      alpha:{capabilities},gone:{capabilities},chat:{capabilities:{...capabilities,tools:false}}}};
    writeFileSync(home+'/.config/opencode/opencode.json',JSON.stringify({providers:{pag}}));
  }
  config();
  const calls:string[]=[];
  let names=['alpha','alpha','chat','unknown'], model='alpha', delegate=false;
  const pag=new PagVoice(base,home,async (url,init)=>{
    calls.push(init.method+' '+url);
    expect(init.redirect).toBe('error');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer '+key);
    if(init.method==='GET') return Response.json({data:names.map(id=>({id}))});
    const body=JSON.parse(String(init.body));
    if(body.messages[0].role==='system') {
      expect(body.messages[0].content).toContain('вызови delegate');
      expect(body.messages[0].content).not.toContain('clientMessageId');
    }
    expect(body.model).toBe('alpha');
    expect(body.stream).toBe(true);
    expect(body.tools[0].function.name).toBe('delegate');
    expect(body.messages.at(-1).content).toBe('Проверка');
    const delta=delegate ? {content:'Передал',tool_calls:[{index:0,id:'1',type:'function',function:{name:'delegate',arguments:'{}'}}]} : {content:'Готово'};
    const chunk={model,choices:[{index:0,delta,finish_reason:delegate?'tool_calls':'stop'}]};
    return new Response('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  const {cascade}=new VoiceProviders(home,()=>false,fetch,undefined,pag);
  const output:string[]=[];
  const run=(route=id)=>cascade.generateCloud(route,[{role:'user',content:'Проверка'}],new AbortController().signal,x=>output.push(x));
  return {run,pag,cascade,calls,output,config,delegate:()=>delegate=true,wrong:()=>model='other',remove:()=>names=[],cleanup:()=>rmSync(home,{recursive:true})};
}

test('PAG only adds compatible LLMs, streams text and delegates via exact model',async()=>{
  const f=fixture();
  try {
    const before=f.cascade.catalog();
    await f.pag.refresh();
    expect(f.cascade.catalog()).toEqual({...before,llm:[...before.llm,{id,name:'alpha'}]});
    expect(await f.run()).toBe('answer');
    expect(f.output).toEqual(['Готово']);
    f.delegate();
    expect(await f.run()).toBe('delegate');
    expect(f.calls.filter(x=>x.startsWith('POST'))).toEqual(Array(2).fill('POST '+base+'/chat/completions'));
    f.wrong();
    await expect(f.run()).rejects.toThrow('точный ID');
  } finally {f.cleanup();}
});

test('PAG never falls back or sends prompts after model removal or endpoint change',async()=>{
  const f=fixture();
  try {
    await f.pag.refresh();
    await expect(f.run('voice-pag/chat')).rejects.toThrow('PAG');
    f.remove();
    await expect(f.run()).rejects.toThrow('PAG');
    f.config('https://other.invalid/v1');
    await f.pag.refresh();
    expect(f.pag.options()).toEqual([]);
    expect(f.calls).toEqual(Array(2).fill('GET '+base+'/models'));
  } finally {f.cleanup();}
});

test('Cascade with Secretary routes PAG answers to selected TTS and tool calls only to Secretary',async()=>{
  const f=fixture(), spoken:string[]=[], submitted:any[]=[], events:any[]=[];
  await f.pag.refresh();
  let text='Проверка';
  const pipeline={mode:'cascade' as const,asr:'mic',llm:id,tts:'voice'};
  const pending=Promise.withResolvers<void>();
  const started=Promise.withResolvers<void>();
  let hold=false;
  const stream=new Cascade({
    ...f.cascade,
    async generateCloud(...args){
      const action=await f.cascade.generateCloud(...args);
      if(hold){started.resolve();await pending.promise;}
      return action;
    },
    catalog:()=>({llm:f.pag.options(),asr:[{id:'mic',name:'mic'}],tts:[{id:'voice',name:'voice',voices:['a']}]}),
    openAsr:()=>({ready:Promise.resolve(),audio(){},stop(){},finish:async()=>text}),
    async speakCloud(_,__,answer,___,emit){spoken.push(answer);emit('AAA=');},
  },pipeline,'a',e=>events.push(e),'call','stream',()=>{},()=>{},{list:()=>[]} as any,new Set(),undefined,undefined,
    (value,turn)=>submitted.push([value,turn]));
  async function say(){
    const turn=crypto.randomUUID();
    stream.audio('AAA=',turn);
    stream.commit(turn);stream.commit(turn);
    for(let i=0;i<100 && !events.some(e=>e.kind==='done' && e.turnId===turn);i++)await Bun.sleep(2);
    expect(events.filter(e=>e.kind==='done' && e.turnId===turn)).toHaveLength(1);
    stream.played(turn);
    return turn;
  }
  try{
    await say();
    expect(submitted).toEqual([]);
    f.delegate();
    const turn=await say();
    expect(submitted).toEqual([[text,turn]]);
    text='А откуда ты это знаешь?';
    const follow=await say();
    expect(submitted[1]).toEqual([text,follow]);
    text='Секретарь, а во сколько?';
    const when=await say();
    expect(submitted).toHaveLength(3);
    expect(submitted[2]).toEqual([text,when]);
    expect(spoken).toEqual(['Готово']);
    expect(f.calls.filter(c=>c.startsWith('POST'))).toHaveLength(2);
    hold=true;
    text='Проверка';
    const cancelled=crypto.randomUUID();
    stream.audio('AAA=',cancelled);stream.commit(cancelled);
    await started.promise;
    expect(f.calls.filter(c=>c.startsWith('POST'))).toHaveLength(3);
    stream.cancel(0,cancelled);
    pending.resolve();
    await Bun.sleep(0);
    expect(submitted).toHaveLength(3);
    expect(spoken).toEqual(['Готово']);
  }finally{stream.close();f.cleanup();}
});
