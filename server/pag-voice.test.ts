import {test,expect} from 'bun:test';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {VoiceProviders} from './voice-providers';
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
    expect(body.model).toBe('alpha');
    expect(body.stream).toBe(true);
    expect(body.tools[0].function.name).toBe('delegate');
    expect(body.messages[0].content).toBe('Проверка');
    const delta=delegate ? {tool_calls:[{index:0,id:'1',type:'function',function:{name:'delegate',arguments:'{}'}}]} : {content:'Готово'};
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
