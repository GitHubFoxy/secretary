import { expect, test } from 'bun:test';
import { cloudGenerator, llmCatalog, type CascadeAccount } from './cloud-llm';
import { cloudAsr, cloudSpeaker, mediaCatalog } from './cloud-media';

const models = {
  llm:['gpt-4.1-2025-04-14','gpt-4.1-mini-2025-04-14','gpt-4.1-nano-2025-04-14','gpt-4o-mini-2024-07-18'],
  asr:['gpt-4o-transcribe','gpt-4o-mini-transcribe'],
  tts:['gpt-4o-mini-tts','tts-1'],
};
const options = (kind:keyof typeof models) => models[kind].map((name,i)=>({name,id:kind+'?opaque='+i}));
const key = 'synthetic-only';
const account:CascadeAccount = {
  options,
  resolve(id) {
    const item = [...options('llm'),...options('asr'),...options('tts')].find(o=>o.id===id);
    return item && {model:item.name,key};
  },
};
const signal = new AbortController().signal;
const messages = [{role:'user' as const,content:'Пример'}];

test('catalog adds exact OpenAI options without resolving credentials or exposing extra fields',()=>{
  let calls = 0;
  const source:CascadeAccount = {
    options:kind=>[...options(kind).map(o=>({...o,key})),{id:'alias',name:'gpt-4.1'},...options(kind==='llm'?'asr':'llm')],
    resolve(){ calls++; throw Error(key); },
  };
  const media = mediaCatalog(source);
  expect(llmCatalog(source)).toEqual([...llmCatalog(),...options('llm')]);
  expect(media.asr).toEqual([...mediaCatalog().asr,...options('asr')]);
  expect(media.tts.slice(-2).map(({voices,...option})=>option)).toEqual(options('tts'));
  expect(media.tts.at(-2)?.voices).toContain('marin');
  expect(media.tts.at(-1)?.voices).not.toContain('marin');
  expect(calls).toBe(0);
});

function reply(model:string) {
  const part = JSON.stringify({model,choices:[{index:0,delta:{content:'Ответ'},finish_reason:'stop'}]});
  return new Response('data: '+part+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
}

test('OpenAI sends the selected snapshot, checks streamed IDs and never retries redirects',async()=>{
  for (const {id,name} of options('llm')) {
    let output = '';
    const generate = cloudGenerator(async (url,init)=>{
      expect(String(url)).toBe('https://api.openai.com/v1/chat/completions');
      expect(init.redirect).toBe('error');
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer '+key);
      const body = JSON.parse(String(init.body));
      expect(body.model).toBe(name);
      expect(body.provider).toBeUndefined();
      expect(body.tools[0].function.name).toBe('delegate');
      return reply(name);
    });
    expect(await generate(id,messages,signal,t=>output+=t,account)).toBe('answer');
    expect(output).toBe('Ответ');
  }
  for(const response of [reply('gpt-4.1'),Response.redirect('https://invalid.example/')]){
    let count = 0;
    const generate = cloudGenerator(async()=>{ count++; return response; });
    await expect(generate(options('llm')[0].id,messages,signal,()=>{count++;},account)).rejects.toThrow();
    expect(count).toBe(1);
  }
});

test('TTS sends voice and model to fixed speech route and streams aligned PCM16',async()=>{
  for(const {name,id} of options('tts')){
    const parts:string[] = [];
    const speak = cloudSpeaker(async (url,init)=>{
      expect(String(url)).toBe('https://api.openai.com/v1/audio/speech');
      expect(init.redirect).toBe('error');
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer '+key);
      expect(JSON.parse(String(init.body))).toEqual({model:name,input:'Пример',voice:'alloy',response_format:'pcm'});
      return new Response(new ReadableStream({start(stream){
        stream.enqueue(Uint8Array.of(1,2,3));
        stream.enqueue(Uint8Array.of(4));
        stream.close();
      }}),{headers:{'Content-Type':'audio/pcm'}});
    });
    await speak(id,'alloy','Пример',signal,b=>parts.push(b),account);
    expect(parts).toEqual(['AQI=','AwQ=']);
  }
  for(const response of [new Response(key,{status:401}),new Response('{}'),
    Response.redirect('https://invalid.example/'),new Response(Uint8Array.of(1),{headers:{'Content-Type':'audio/pcm'}})]){
    const speak = cloudSpeaker(async()=>response);
    const parts:string[] = [];
    await expect(speak(options('tts')[0].id,'alloy','text',signal,b=>parts.push(b),account)).rejects.toThrow(/HTTP|PCM16/);
    expect(parts).toEqual([]);
  }
});

function socketFixture(){
  let socket:Socket;
  class Socket {
    readyState = 1;
    sent:any[] = [];
    onopen!:()=>void;
    onmessage!:(e:{data:string})=>void;
    constructor(public url:string,public options:any){ socket=this; }
    send(frame:string){ this.sent.push(JSON.parse(frame)); }
    close(){ this.readyState=3; }
    emit(frame:object){ this.onmessage({data:JSON.stringify(frame)}); }
  }
  return {open:cloudAsr(Socket as unknown as typeof WebSocket), get socket(){return socket;}};
}

test('ASR sends audio only after exact transcription model confirmation',async()=>{
  for(const {name,id} of options('asr')){
    const f = socketFixture();
    const input = f.open(id,account);
    const ws = f.socket;
    expect(ws.url).toBe('wss://api.openai.com/v1/realtime?intent=transcription');
    expect(ws.options.followRedirects).toBe(false);
    expect(ws.options.headers.Authorization).toBe('Bearer '+key);
    ws.onopen();
    const session = ws.sent[0].session;
    expect(session.audio.input.transcription).toEqual({model:name,language:'ru'});
    expect(session.audio.input.format.rate).toBe(24000);
    expect(()=>input.audio('AQI=')).toThrow();
    ws.emit({type:'session.updated',session});
    await input.ready;
    input.audio('AQI=');
    const result = input.finish();
    expect(ws.sent.slice(1)).toEqual([{type:'input_audio_buffer.append',audio:'AQI='},{type:'input_audio_buffer.commit'}]);
    ws.emit({type:'conversation.item.input_audio_transcription.completed',transcript:'Текст'});
    expect(await result).toBe('Текст');
  }
  for (const redirect of [false,true]) {
    const f = socketFixture();
    const input = f.open(options('asr')[0].id,account);
    f.socket.onopen();
    const session = f.socket.sent[0].session;
    if (redirect) f.socket.url='wss://invalid.example/';
    else session.audio.input.transcription.model='other';
    f.socket.emit({type:'session.updated',session});
    await expect(input.ready).rejects.toThrow();
    expect(f.socket.readyState).toBe(3);
  }
});

test('revoked, malformed, mismatched and cross-kind routes fail before transport',async()=>{
  let calls=0;
  const transport = async()=>{ calls++; throw Error(key); };
  const generate = cloudGenerator(transport), speak = cloudSpeaker(transport);
  const f = socketFixture();
  for(const resolve of [()=>undefined,()=>({model:'other',key}),()=>{throw Error(key);},
      (id:string)=>({...account.resolve(id)!,key:'invalid\nkey'})]){
    const source={options,resolve};
    await expect(generate(options('llm')[0].id,messages,signal,()=>{},source)).rejects.toThrow('Модель OpenAI недоступна');
    await expect(speak(options('tts')[0].id,'alloy','test',signal,()=>{},source)).rejects.toThrow('Модель OpenAI недоступна');
    expect(()=>f.open(options('asr')[0].id,source)).toThrow('Модель OpenAI недоступна');
  }
  expect(()=>f.open(options('llm')[0].id,account)).toThrow();
  await expect(speak(options('tts')[1].id,'marin','test',signal,()=>{},account)).rejects.toThrow();
  await expect(generate(options('llm')[0].id,messages,AbortSignal.abort(),()=>{},account)).rejects.toThrow();
  expect(f.socket).toBeUndefined();
  expect(calls).toBe(0);
});

test('credentials are resolved per request, including after reauthorization',async()=>{
  let credential = 'first';
  const source:CascadeAccount = {options,resolve:id=>({model:account.resolve(id)!.model,key:credential})};
  const auth:string[] = [];
  const generate = cloudGenerator(async (_,init)=>{
    auth.push(new Headers(init.headers).get('authorization')!);
    return reply(models.llm[0]);
  });
  const call = ()=>generate(options('llm')[0].id,messages,signal,()=>{},source);
  await call();
  credential = '';
  await expect(call()).rejects.toThrow();
  credential = 'second';
  await call();
  expect(auth).toEqual(['Bearer first','Bearer second']);
});

test('legacy routes and OpenAI use independent credentials and endpoints in the same process',async()=>{
  const child = Bun.spawn([process.execPath,'-e',`
    import assert from 'node:assert/strict';
    import {llmCatalog,cloudGenerator} from './cloud-llm';
    import {mediaCatalog,cloudAsr,cloudSpeaker} from './cloud-media';
    const model='gpt-4.1-mini-2025-04-14';
    const account={
      options:kind=>kind==='llm'?[{id:'opaque',name:model}]:[],
      resolve:id=>id==='opaque'?{model,key:'account'}:undefined
    };
    assert.deepEqual(llmCatalog(account),[{id:'old',name:'old'},{id:'opaque',name:model}]);
    assert.deepEqual(mediaCatalog(account).asr.map(o=>o.id),['realtime']);
    assert.deepEqual(mediaCatalog(account).tts.map(o=>o.id),['cartesia']);
    const signal=new AbortController().signal;
    const generate=cloudGenerator(async(url,init)=>{
      const body=JSON.parse(init.body);
      const old=body.model==='old';
      assert.equal(String(url),old?'https://gateway.invalid/chat/completions':'https://api.openai.com/v1/chat/completions');
      assert.equal(init.headers.Authorization,'Bearer '+(old?'gateway':'account'));
      const part=JSON.stringify({model:body.model,choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}]});
      return new Response('data: '+part+'\\n\\ndata: [DONE]\\n\\n',{headers:{'Content-Type':'text/event-stream'}});
    });
    for(const id of ['old','opaque']) assert.equal(await generate(id,[],signal,()=>{},account),'answer');
    const speak=cloudSpeaker(async(url,init)=>{
      assert.equal(url,'https://api.cartesia.ai/tts/bytes');
      assert.equal(init.headers['X-API-Key'],'legacy-speech');
      return new Response(Uint8Array.of(1,2));
    });
    await speak('cartesia','legacy','test',signal,pcm=>assert.equal(pcm,'AQI='),account);
    const open=cloudAsr(class {
      readyState=1;
      constructor(url,options){
        assert.equal(options.headers.Authorization,'Bearer legacy-asr');
        queueMicrotask(()=>this.onopen());
      }
      send(text){
        assert.equal(JSON.parse(text).session.audio.input.transcription.model,'gpt-4o-transcribe');
        this.onmessage({data:JSON.stringify({type:'session.updated'})});
      }
      close(){}
    });
    const input=open('realtime',account);
    await input.ready;
    input.stop();
  `],{cwd:import.meta.dir,stderr:'pipe',env:{
    HOME:'/nonexistent-cascade-fixture',
    SECRETARY_CALL_KEY:'gateway', SECRETARY_CALL_ENDPOINT:'https://gateway.invalid/chat/completions',
    SECRETARY_CALL_MODELS:'old', SECRETARY_OPENAI_ASR_KEY:'legacy-asr',
    SECRETARY_CARTESIA_KEY:'legacy-speech', SECRETARY_CARTESIA_VOICES:'legacy',
  }});
  const errors = await new Response(child.stderr).text();
  expect(await child.exited,errors).toBe(0);
});
