import {expect, test} from 'bun:test';
import {mkdtempSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {VoiceProviders} from './voice-providers';
import {gatewayAnswer} from './cloud-llm';
import {VoiceCalls} from './calls';
import {openDatabase} from './database';
import {Realtime} from './realtime';

const key='API'+'a'.repeat(14), secret='b'.repeat(40);
const dir=()=>mkdtempSync(tmpdir()+'/providers-');
const account={provider:'livekit' as const,id:1};
async function connect(p:VoiceProviders){
  const {revision}=await p.command({...account,action:'status'});
  return p.command({...account,action:'connect',revision,key,secret});
}

test('independent credentials, no secret returned, stale selections stop before transport', async()=>{
  const root=dir();
  const urls:string[]=[];
  const open=()=>new VoiceProviders(root,()=>false,(async(url:string)=>{
    urls.push(url);
    return Response.json({data:[{id:'llama-3.3-70b-versatile'},{id:'whisper-large-v3'},{id:'whisper-large-v3-turbo',active:false}]});
  }) as typeof fetch);
  try{
    const p=open();
    const status=await connect(p);
    expect(urls).toEqual([]);
    expect(statSync(root+'/voice-livekit.json').mode & 0o777).toBe(0o600);
    const groq={id:1,provider:'groq' as const};
    const revision=(await p.command({...groq,action:'status'})).revision;
    await p.command({...groq,revision,action:'connect',key:'gsk_'+'g'.repeat(50)});
    expect(urls).toEqual(['https://api.groq.com/openai/v1/models']);
    const q=open(), catalog=q.cascade.catalog();
    for(const kind of ['asr','llm','tts'] as const) {
      expect(catalog[kind].some(o=>o.id.startsWith('voice-livekit/'))).toBeTrue();
      expect(catalog[kind].filter(o=>o.id.startsWith('voice-groq/'))).toHaveLength(kind==='tts'?0:1);
    }
    const json=JSON.stringify({status,catalog});
    expect(json).not.toContain(key);
    expect(json).not.toContain(secret);
    const old=q.options('asr')[0]!.id;
    expect(()=>q.cascade.openAsr(q.options('llm')[0]!.id)).toThrow();
    await connect(q);
    expect(()=>q.cascade.openAsr(old)).toThrow();
    expect((await q.command({...groq,action:'status'})).connected).toBeTrue();
    expect(()=>q.command({id:1,provider:'secretary' as any,action:'connect'})).toThrow();
  } finally {rmSync(root,{recursive:true})}
});

test('Native signs an inference session for the selected LiveKit model and sends session.update',async()=>{
  const root=dir(), db=openDatabase(':memory:');
  const calls=new VoiceCalls(db,()=>{});
  const p=new VoiceProviders(root,()=>calls.busy);
  const responses:any[]=[],sent:any[]=[];
  const send=(m:object)=>responses.push(m);
  const ws={readyState:1,bufferedAmount:0,send:(m:string)=>sent.push(JSON.parse(m)),close(){}} as unknown as WebSocket;
  const attempts:string[]=[];
  const rt=new Realtime(calls,()=>{},{},(url,jwt)=>{
    attempts.push(url.href);
    expect(JSON.parse(Buffer.from(jwt.split('.')[1]!,'base64url').toString()).inference.perform).toBeTrue();
    return ws;
  },undefined,undefined,p.cascade,undefined,p);
  try {
    await connect(p);
    const selected=(await rt.models({id:1})).models.at(-1)!;
    const cmd={id:1,model:selected.id,voice:'marin',callId:crypto.randomUUID(),streamId:crypto.randomUUID()};
    calls.start(cmd,send);
    const pending=rt.start(cmd,send);
    ws.onopen!(new Event('open'));
    expect(sent[0].type).toBe('session.update');
    expect(sent[0].session.audio.output.voice).toBe('marin');
    ws.onmessage!(new MessageEvent('message',{data:JSON.stringify({type:'session.updated'})}));
    await pending;
    const pcm=Buffer.alloc(4800).toString('base64');
    const stream=rt.stream(cmd,send);
    stream.audio(pcm);
    stream.commit();
    expect(sent.slice(1).map(event=>event.type)).toEqual(['input_audio_buffer.append','input_audio_buffer.commit','response.create']);
    for(const event of [
      {type:'input_audio_buffer.committed',item_id:'u'},
      {type:'response.created',response:{id:'r'}},
      {type:'response.output_audio.delta',response_id:'r',item_id:'a',delta:pcm},
      {type:'response.done',response:{id:'r',status:'completed'}},
    ]) ws.onmessage!(new MessageEvent('message',{data:JSON.stringify(event)}));
    expect(responses.map(e=>e.kind)).toEqual(['ready','thinking','audio','done']);
    expect(attempts).toEqual(['wss://agent-gateway.livekit.cloud/v1/realtime?model='+encodeURIComponent(selected.name)]);
    expect(JSON.stringify(responses)).not.toContain(key);
    await expect(connect(p)).rejects.toThrow();
  } finally {rt.close(send);calls.close(send);db.close();rmSync(root,{recursive:true})}
});

test('LLM requests are pinned to each gateway and reject a different model',async()=>{
  for(const provider of ['groq','livekit'] as const){
    const model=provider==='groq'?'llama-3.3-70b-versatile':'openai/gpt-5.4-mini';
    const invoke=(actual:string)=>gatewayAnswer({provider,model,key},[],new AbortController().signal,()=>{},async(url,init)=>{
      expect(String(url)).toBe(provider==='groq'?'https://api.groq.com/openai/v1/chat/completions':'https://agent-gateway.livekit.cloud/v1/chat/completions');
      expect(init.redirect).toBe('error');
      const chunk={model:actual,choices:[{index:0,delta:{content:'Ответ'},finish_reason:'stop'}]};
      return new Response('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
    });
    expect(await invoke(model)).toBe('answer');
    await expect(invoke('another')).rejects.toThrow();
  }
});

test('credentials alone do not prove LiveKit access or successful model discovery',async()=>{
  const root=dir();
  try {
    const p=new VoiceProviders(root,()=>false);
    const status=await connect(p);
    expect(status).toMatchObject({configured:true,connected:false,catalog:'static'});
    expect((await p.command({...account,action:'refresh',revision:status.revision})).connected).toBeFalse();
    expect(p.options('native').length).toBeGreaterThan(0);
  } finally {rmSync(root,{recursive:true})}
});

test('wrong LiveKit model or voice blocks Native before microphone audio',async()=>{
  for(const session of [{model:'another'},{audio:{output:{voice:'other'}}},{voice:'other'}]){
    const root=dir(), db=openDatabase(':memory:');
    const calls=new VoiceCalls(db,()=>{});
    const p=new VoiceProviders(root,()=>calls.busy);
    const events:any[]=[];
    const send=(event:object)=>events.push(event);
    const ws={readyState:1,bufferedAmount:0,send(){},close(){}} as unknown as WebSocket;
    const rt=new Realtime(calls,()=>{},{},()=>ws,undefined,undefined,p.cascade,undefined,p);
    try {
      await connect(p);
      const cmd={id:1,model:p.options('native')[0]!.id,voice:'marin',callId:crypto.randomUUID(),streamId:crypto.randomUUID()};
      calls.start(cmd,send);
      const pending=rt.start(cmd,send);
      ws.onopen!(new Event('open'));
      ws.onmessage!(new MessageEvent('message',{data:JSON.stringify({type:'session.updated',session})}));
      await expect(pending).rejects.toThrow();
      expect(events.some(e=>e.kind==='ready')).toBeFalse();
      expect(()=>rt.stream(cmd,send)).toThrow();
    } finally {rt.close(send);calls.close(send);db.close();rmSync(root,{recursive:true})}
  }
});

import {Secrets} from './secrets';
import {readFileSync,chmodSync,unlinkSync,writeFileSync} from 'node:fs';

test('owner links a pinned project, never copies credentials, revokes independently',async()=>{
  const root=dir(), store=new Secrets(root);
  let busy=false;
  const open=()=>new VoiceProviders(root,()=>busy,fetch,root);
  let p=open();
  const status=()=>p.command({...account,action:'status'});
  const link=(revision:string)=>p.command({...account,revision,action:'link'});
  try {
    await store.set('LIVEKIT_API_KEY',key);
    await store.set('LIVEKIT_API_SECRET',secret);
    expect((await status()).savedAvailable).toBe(false);
    await store.set('LIVEKIT_URL','wss://test.livekit.cloud');
    const before=await status();
    expect(before.savedAvailable).toBe(true);
    expect(p.options('native')).toEqual([]);
    await expect(p.command({...account,id:2,revision:before.revision,action:'link'})).rejects.toThrow();
    busy=true;
    await expect(link(before.revision)).rejects.toThrow();
    busy=false;
    await store.set('LIVEKIT_URL','wss://next.livekit.cloud');
    await expect(link(before.revision)).rejects.toThrow();
    const linked=await link((await status()).revision);
    expect(linked.linked).toBe(true);
    const file=root+'/voice-livekit.json';
    for(const text of [readFileSync(file,'utf8'),JSON.stringify(linked)]) {
      for(const token of [key,secret,'next.livekit.cloud']) expect(text).not.toContain(token);
    }
    await expect(connect(p)).rejects.toThrow();
    const id=p.options('native')[0].id;
    await store.set('OTHER','value');
    p=open();
    expect(p.resolve(id)?.model).toBe('openai/gpt-realtime-2.1');
    for(const kind of ['asr','llm','tts'] as const) expect(p.options(kind).length).toBeGreaterThan(0);
    chmodSync(root+'/secrets.json',0o644);
    expect(p.resolve(id)).toBeUndefined();
    chmodSync(root+'/secrets.json',0o600);
    await store.set('LIVEKIT_API_SECRET',secret+'c');
    expect(p.resolve(id)).toBeUndefined();
    expect(p.options('asr')).toEqual([]);
    const stale=await status();
    expect(stale.models).toEqual([]);
    await p.command({...account,action:'disconnect',revision:stale.revision});
    expect(await store.get('LIVEKIT_API_SECRET')).toBe(secret+'c');
    p=open();
    await link((await status()).revision);
    expect(p.resolve(id)).toBeUndefined();
    unlinkSync(root+'/secrets.key');
    expect(p.options('native')).toEqual([]);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('saved credentials never overwrite explicit, damaged or externally changed settings',async()=>{
  const root=dir(), store=new Secrets(root);
  try {
    await store.set('LIVEKIT_URL','wss://test.livekit.cloud');
    await store.set('LIVEKIT_API_KEY',key);
    await store.set('LIVEKIT_API_SECRET',secret);
    const open=()=>new VoiceProviders(root,()=>false,fetch,root);
    const stale=open(), p=open();
    const status=(v:VoiceProviders)=>v.command({...account,action:'status'});
    const revision=(await status(stale)).revision;
    const explicit=await connect(p);
    expect(explicit.savedAvailable).toBe(false);
    await expect(stale.command({...account,action:'link',revision})).rejects.toThrow();
    await expect(p.command({...account,action:'link',revision:explicit.revision})).rejects.toThrow();
    const file=root+'/voice-livekit.json';
    writeFileSync(file,'broken');
    const broken=open();
    await expect(broken.command({...account,action:'link',revision:(await status(broken)).revision})).rejects.toThrow();
    expect(readFileSync(file,'utf8')).toBe('broken');
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('disconnect in another instance invalidates all prior LiveKit routes immediately',async()=>{
  const root=dir(), store=new Secrets(root);
  try {
    await store.set('LIVEKIT_URL','wss://test.livekit.cloud');
    await store.set('LIVEKIT_API_KEY',key);
    await store.set('LIVEKIT_API_SECRET',secret);
    const open=()=>new VoiceProviders(root,()=>false,fetch,root);
    const reader=open();
    const status=(v:VoiceProviders)=>v.command({...account,action:'status'});
    await reader.command({...account,action:'link',revision:(await status(reader)).revision});
    const id=reader.options('native')[0].id;
    expect(reader.resolve(id)?.model).toBeDefined();
    const peer=open();
    await peer.command({...account,action:'disconnect',revision:(await status(peer)).revision});
    expect(!!reader.resolve(id)).toBe(false);
    expect((await status(reader)).models).toEqual([]);
    for(const kind of ['native','asr','llm','tts'] as const) expect(reader.options(kind)).toEqual([]);
    expect(await store.get('LIVEKIT_API_KEY')).toBe(key);
  } finally {rmSync(root,{recursive:true,force:true});}
});
