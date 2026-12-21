import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { Nodes } from './nodes';

function fixture() {
  const db=new Database(':memory:');
  const nodes=new Nodes(db,()=>{});
  function pair(code:string) {
    const body=JSON.stringify({code});
    return nodes.pair(new Request('http://localhost/node/pair',{method:'POST',body,headers:{'content-length':String(body.length)}}));
  }
  async function add(name:string) {
    const {code}=nodes.issue(name);
    const {id,token}=await (await pair(code)).json();
    const authorize=()=>nodes.authorize(new Request('http://localhost/node',{headers:{authorization:'Bearer '+token}}));
    return {id,token,code,authorize};
  }
  function connect(id:string) {
    const frames:any[]=[];
    const socket={closed:false,send(s:string){frames.push(JSON.parse(s));return s.length;},close(){this.closed=true;}};
    const send=(msg:object)=>nodes.receive(id,socket,JSON.stringify(msg));
    nodes.connect(id,socket);
    send({type:'hello',instance:crypto.randomUUID(),home:'/home/demo',platform:'linux',harnesses:['claude']});
    return {frames,socket,send};
  }
  function start(id:string) {
    const events:any[]=[];
    const promise=nodes.turn(id,2,'claude')({
      folder:'/home/demo',model:'test',reasoning:null,resumeId:null,
      mcpRole:'specialist',mcpUrl:'http://127.0.0.1:1/mcp/2',mcpToken:'private-host-token',
      stop:new AbortController().signal,interrupt:new AbortController().signal,
      onDispatching(){events.push('dispatch');},onAccepted(){events.push('accepted');},
      onSessionId(){},onEvent(e){events.push(e);},
    },'test',[]);
    return {events,promise};
  }
  return {nodes,db,add,connect,start,pair};
}

test('single-use code, persistent identity, revocation invalidates credentials',async()=>{
  const {db,nodes,add,connect,pair}=fixture();
  const a=await add('Mac');
  expect((await pair(a.code)).status).toBe(403);
  expect(a.authorize()).toBe(a.id);
  expect(()=>nodes.issue('mac')).toThrow();
  expect(JSON.stringify(nodes.list())).not.toContain(a.token);
  expect(new Nodes(db,()=>{}).list()[0].online).toBe(false);
  const c=connect(a.id);
  expect(nodes.list()[0].online).toBe(true);
  nodes.revoke(a.id);
  expect(c.socket.closed).toBe(true);
  expect(a.authorize()).toBeUndefined();
  expect(connect(a.id).socket.closed).toBe(true);
});

test('events scoped to connection and sequence, credentials stay on Host',async()=>{
  const {nodes,add,connect,start}=fixture();
  const a=await add('Mac'), b=await add('Linux');
  const c=connect(a.id), other=connect(b.id);
  const {events,promise}=start(a.id);
  const {turnId}=c.frames.at(-1);
  expect(JSON.stringify(c.frames)).not.toContain('private-host-token');
  expect(other.frames).toEqual([{type:'ready'}]);
  const ack={turnId,type:'accepted',seq:1};
  other.send(ack);
  expect(events).toEqual(['dispatch']);
  c.send(ack); c.send(ack);
  c.send({turnId,type:'event',seq:2,event:{type:'secret_request'}});
  const result={type:'result',result:'ok'};
  c.send({turnId,type:'event',seq:3,event:result});
  c.send({turnId,type:'finish',seq:4,ok:true});
  expect(await promise).toBe(true);
  expect(events).toEqual(['dispatch','accepted',result]);
  nodes.revoke(a.id); nodes.revoke(b.id);
});

test('disconnect after dispatch rejects, no replay or stale close on reconnect',async()=>{
  const {nodes,add,connect,start}=fixture();
  const {id}=await add('Mac');
  const c=connect(id);
  expect(connect(id).socket.closed).toBe(true);
  const {events,promise}=start(id);
  nodes.disconnect(id,c.socket);
  await expect(promise).rejects.toThrow('потеряна');
  const next=connect(id);
  nodes.disconnect(id,c.socket);
  c.send({type:'accepted',turnId:c.frames.at(-1).turnId,seq:1});
  expect(events).toEqual(['dispatch']);
  expect(next.frames).toEqual([{type:'ready'}]);
  expect(nodes.list()[0].online).toBe(true);
  nodes.revoke(id);
});
