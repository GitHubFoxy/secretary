import {Database} from 'bun:sqlite';
import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startupTrust} from './node-desktop';
import {Nodes} from './nodes';

function fixture(){
  const db=new Database(':memory:');
  const nodes=new Nodes(db,()=>{});
  function pair(code:string,mode?:string){
    const body=JSON.stringify({code,mode});
    return nodes.pair(new Request('https://host.invalid/node/pair',{
      method:'POST',headers:{'content-length':String(body.length)},body,
    }));
  }
  async function add(name:string){
    const response=await pair(nodes.issue(name,'desktop').code,'desktop');
    return (await response.json()).id as string;
  }
  function link(id:string,hello:object={platform:'linux',allowed:true,capability:'workspaceProbe'}){
    const sent:any[]=[];
    const socket={closed:false,send(s:string){sent.push(JSON.parse(s));return s.length},close(){this.closed=true}};
    const receive=(frame:object)=>nodes.receive(id,socket,JSON.stringify(frame));
    nodes.connect(id,socket);
    receive({type:'hello',...hello});
    const row=nodes.list().find(n=>n.id===id) as any;
    return {sent,receive,socket,row,session:row?.desktop?.session,close:()=>nodes.disconnect(id,socket)};
  }
  return {nodes,db,add,link,pair,[Symbol.dispose](){
    for(const n of nodes.list())nodes.revoke(n.id);
    db.close();
  }};
}

test('one-use pairing separates desktop, regular and Mac credentials',async()=>{
  using f=fixture();
  const code=f.nodes.issue('one','desktop').code;
  expect((await f.pair(code)).status).toBe(403);
  expect((await f.pair(code,'desktop')).status).toBe(403);
  expect((await f.pair(f.nodes.issue('two').code,'desktop')).status).toBe(403);
  const id=await f.add('three');
  const agent=f.link(id,{platform:'linux',home:'/tmp',harnesses:['codex']});
  expect(agent.socket.closed).toBe(true);
  const mac=f.link(id,{platform:'darwin',macPermissions:true,capability:'workspaceProbe',allowed:true});
  expect(mac.socket.closed).toBe(true);
  const dedicated=f.link(id,{platform:'linux',capability:'workspaceProbe',allowed:true,
    home:'/private',prepareFolder:true,harnesses:['claude'],codexImages:true});
  expect(dedicated.row).toMatchObject({online:true,mode:'desktop',home:'',harnesses:[]});
  expect(dedicated.row?.maxImages ?? 0).toBe(0);
  await expect(f.nodes.prepareFolder(id,'/tmp')).rejects.toThrow();
  expect(dedicated.sent).toHaveLength(1);
});

test('probe is bound to the exact peer, session and request, no content in audit',async()=>{
  using f=fixture();
  const a=await f.add('alpha'),b=await f.add('beta');
  const first=f.link(a),second=f.link(b);
  expect(()=>f.nodes.desktopRequest(b,first.session)).toThrow();
  const result=f.nodes.desktopRequest(a,first.session);
  expect(()=>f.nodes.desktopRequest(a,first.session)).toThrow();
  const reply={type:'desktopResult',requestId:first.sent.at(-1).requestId,ok:true,debug:'private'};
  second.receive(reply);
  first.receive({...reply,requestId:crypto.randomUUID()});
  first.receive({type:'desktopAccess',allowed:false});
  await expect(result).rejects.toThrow();
  first.receive(reply);
  expect(()=>f.nodes.desktopRequest(a,first.session)).toThrow();
  expect(JSON.stringify(f.nodes.desktopAudit(a))).not.toContain('private');
  expect(f.nodes.desktopAudit(b).events).toHaveLength(2);
});

test('stop supersedes an unfinished probe; late frames never survive reconnect or revoke',async()=>{
  using f=fixture();
  const id=await f.add('desk');
  const first=f.link(id);
  const probe=f.nodes.desktopRequest(id,first.session);
  const stop=f.nodes.desktopRequest(id,first.session,true);
  await expect(probe).rejects.toThrow();
  expect(first.sent.at(-1).type).toBe('desktopStop');
  first.receive({type:'desktopResult',requestId:first.sent.at(-1).requestId,ok:true});
  expect(await stop).toEqual({confirmed:true});
  expect(()=>f.nodes.desktopRequest(id,first.session)).toThrow();
  first.close();
  const next=f.link(id);
  expect(()=>f.nodes.desktopRequest(id,first.session)).toThrow();
  const pending=f.nodes.desktopRequest(id,next.session);
  first.receive({type:'desktopResult',requestId:next.sent.at(-1).requestId,ok:true});
  f.nodes.revoke(id);
  await expect(pending).rejects.toThrow();
  expect(next.socket.closed).toBe(true);
  expect(f.nodes.list()).toHaveLength(0);
});

for(const race of ['stop','rebind']){
  test('manual run cannot undo concurrent '+race,()=>{
    const dir=mkdtempSync(join(tmpdir(),'desktop-race-'));
    const file=join(dir,'trust.sqlite');
    const db=new Database(file,{create:true});
    const other=new Database(file);
    try{
      db.exec("CREATE TABLE trust(id TEXT,epoch INTEGER,paused INTEGER); INSERT INTO trust VALUES('old',0,1)");
      const read=()=>db.query('SELECT id,epoch FROM trust').get() as {id:string;epoch:number};
      const observed=read();
      // Another CLI commits between main's snapshot and acquisition of agent.lock.
      other.exec(race==='stop'?'UPDATE trust SET paused=1,epoch=epoch+1':
        "DELETE FROM trust; INSERT INTO trust VALUES('new',0,1)");
      expect(startupTrust(db,observed,false)).toBeNull();
      expect(other.query('SELECT paused FROM trust').get()).toEqual({paused:1});
      const fresh=read();
      expect(startupTrust(db,fresh,true)).toBeNull();
      expect(startupTrust(db,fresh,false)?.id).toBe(fresh.id);
      expect(startupTrust(db,observed,false)).toBeNull();
      expect(startupTrust(db,fresh,true)?.id).toBe(fresh.id);
      expect(other.query('SELECT paused FROM trust').get()).toEqual({paused:0});
    }finally{
      other.close();
      db.close();
      rmSync(dir,{recursive:true,force:true});
    }
  });
}
