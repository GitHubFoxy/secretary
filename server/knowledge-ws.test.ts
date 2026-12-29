import { expect,test } from 'bun:test';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openAuth } from './auth';
import { openDatabase } from './database';
import { grantKnowledge, publishKnowledge } from './knowledge';

test('Owner WS checks Host, separates grants from legacy phrases and never lists answers',async()=>{
  const home=mkdtempSync(join(tmpdir(),'permission-'));
  const root=join(home,'.secretary');
  mkdirSync(root);
  const auth=openAuth(root);
  const db=openDatabase(join(root,'secretary.sqlite'));
  for (const id of [1,2]) db.run("INSERT INTO sessions(id,folder,harness,model,status) VALUES(?,?,'claude','opus','idle')",
    [id,id===1 ? root : home]);
  grantKnowledge(db,2,'legacy','UTC',['Что завтра за урок?']);
  const host=Bun.spawn([process.execPath,join(import.meta.dir,'index.ts')],{
    cwd:home,env:{HOME:home,SECRETARY_PORT:'0',SECRETARY_MCP_PORT:'0',SECRETARY_PREVIEW_PORT:'0'},stdout:'pipe',
  });
  let ws:WebSocket|undefined;
  try {
    const {value}=await host.stdout.getReader().read();
    const url=new URL(new TextDecoder().decode(value).match(/http:\/\/[^\s]+/)![0]);
    ws=new WebSocket('ws://'+url.host+'/ws',{headers:{cookie:'secretary='+auth.pair(auth.createCode(),'test'),origin:url.origin}});
    const receive=(match:(e:any)=>boolean)=>new Promise<any>((resolve,reject)=>{
      ws!.onerror=reject;
      ws!.onmessage=e=>{const message=JSON.parse(e.data);if(match(message)) resolve(message);};
    });
    const hello=await receive(e=>e.type==='hello');
    expect(hello.knowledgeAccess).toBe(true);
    function request(type:string,fields={}) {
      const requestId=crypto.randomUUID();
      const response=receive(e=>e.requestId===requestId);
      ws!.send(JSON.stringify({type,requestId,replyHost:hello.replyHost,...fields}));
      return response;
    }
    const grant={epoch:(await request('knowledgeList')).epoch,id:2,key:'lessons',zone:'UTC',labels:['уроки']};
    expect((await request('knowledgeGrant',{...grant,replyHost:'other'})).type).toBe('error');
    expect((await request('knowledgeGrant',{...grant,id:1})).type).toBe('error');
    const before=await request('knowledgeList');
    expect(before.grants).toMatchObject([{key:'legacy',labels:null,questions:['что завтра за урок']}]);
    expect((await request('knowledgeGrant',grant)).grants).toHaveLength(2);
    publishKnowledge(db,2,{key:'lessons',expected:0,validUntil:new Date(Date.now()+60000).toISOString(),
      entries:[{day:'2027-01-15',answer:'PRIVATE ANSWER',source:'PRIVATE SOURCE'}]});
    const listed=await request('knowledgeList');
    expect(JSON.stringify(listed)).not.toContain('PRIVATE');
    expect((await request('knowledgeRevoke',{...grant,revision:0})).type).toBe('error');
    expect((await request('knowledgeRevoke',{...grant,revision:1})).grants).toHaveLength(1);
    expect((await request('knowledgeGrant',grant)).type).toBe('error');
  } finally {
    ws?.close();
    host.kill(); await host.exited;
    db.close(); rmSync(home,{recursive:true,force:true});
  }
});
