import {test,expect} from 'bun:test';
import {mkdtempSync,statSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {VoiceAccount} from './voice-account';

const key='sk-'+'x'.repeat(38);
const ids=['gpt-realtime','gpt-realtime-mini','gpt-4o-mini-transcribe','tts-1','gpt-4.1-mini-2025-04-14','unsupported'];
function setup() {
  const root=mkdtempSync(tmpdir()+'/voice-');
  let busy=false, status=200;
  const calls:any[]=[];
  const file=root+'/openai.json';
  const open=()=>new VoiceAccount(file,()=>busy,async (url,options)=>{
    calls.push({url,options});
    return Response.json({data:ids.map(id=>({id}))},{status});
  });
  const a=open();
  const run=(action:string,revision=a.status().revision)=>a.command({id:1,action,revision,key});
  return {a,open,file,run,calls,busy:()=>busy=true,deny:()=>status=401,clean:()=>rmSync(root,{recursive:true})};
}
test('only allowlisted models, opaque routes survive restart and refresh, reauthorization invalidates them',async()=>{
  const {a,open,file,run,calls,clean}=setup();
  try {
    expect(a.status().connected).toBeFalse();
    const status=await run('connect');
    expect(status.models).toHaveLength(5);
    expect(JSON.stringify(status)).not.toContain(key);
    expect(calls[0].url).toBe('https://api.openai.com/v1/models');
    expect(calls[0].options.redirect).toBe('error');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const route=a.options('native')[0]!;
    expect(open().resolve(route.id)?.model).toBe(route.name);
    await run('refresh');
    expect(a.resolve(route.id)?.key).toBe(key);
    await expect(run('disconnect',status.revision)).rejects.toThrow();
    await run('connect');
    expect(a.resolve(route.id)).toBeUndefined();
    await run('disconnect');
    expect(open().status().connected).toBeFalse();
    expect(readFileSync(file,'utf8')).not.toContain(key);
  } finally {clean()}
});
test('failed replacement and overlapping writes cannot change a working connection',async()=>{
  const {a,run,deny,busy,clean}=setup();
  try {
    const results=await Promise.allSettled([run('connect'),run('connect')]);
    expect(results.filter(x=>x.status==='fulfilled')).toHaveLength(1);
    const before=a.status();
    deny();
    await expect(run('connect')).rejects.toThrow('401');
    expect(a.status()).toEqual(before);
    await expect(a.command({id:2,action:'status'})).rejects.toThrow();
    busy();
    await expect(run('disconnect')).rejects.toThrow();
    expect(a.status()).toEqual(before);
  } finally {clean()}
});

import {Realtime} from './realtime';
import {VoiceCalls} from './calls';
import {openDatabase} from './database';
test('Native uses only the selected account model on the next call and rejects other component IDs',async()=>{
  const {a,run,clean}=setup();
  const db=openDatabase(':memory:');
  const calls=new VoiceCalls(db,()=>{});
  const send=()=>{};
  const attempts:string[]=[];
  const rt=new Realtime(calls,send,{},(url,token)=>{
    expect(token).toBe(key);
    attempts.push(url.href);
    throw Error('offline');
  },undefined,undefined,undefined,undefined,a);
  try {
    expect((await rt.models({id:1})).models).toHaveLength(0);
    await run('connect');
    for (const opt of (await rt.models({id:1})).models) {
      const cmd={id:1,callId:crypto.randomUUID(),streamId:crypto.randomUUID(),voice:'marin',model:opt.id};
      calls.start(cmd,send);
      expect(calls.busy).toBeTrue();
      expect(()=>rt.start({...cmd,model:a.options('llm')[0]!.id},send)).toThrow();
      try { await rt.start(cmd,send); } catch {}
      expect(attempts.at(-1)).toBe('wss://api.openai.com/v1/realtime?model='+opt.name);
      rt.close(send,cmd.callId);
      calls.end({...cmd,durationMs:0},send);
    }
    expect(attempts).toHaveLength(2);
  } finally {db.close();clean()}
});

test('Native requires the exact input transcription model used in session.update',async()=>{
  const {file,clean}=setup();
  try {
    const account=new VoiceAccount(file,()=>false,async()=>Response.json({data:[{id:'gpt-realtime'},{id:'gpt-4o-transcribe'}]}));
    await account.command({action:'connect',id:1,key,revision:account.status().revision});
    expect(account.options('native')).toEqual([]);
    expect(account.options('asr')).toHaveLength(1);
  } finally {clean()}
});
