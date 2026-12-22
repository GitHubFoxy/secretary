import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { harnessTiming } from './harness';
import { Nodes } from './nodes';

function fixture() {
  const db=new Database(':memory:');
  let changes=0;
  const nodes=new Nodes(db,()=>{ changes++; });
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
  function connect(id:string,platform='linux',home='/home/demo') {
    const frames:any[]=[];
    const socket={closed:false,send(s:string){frames.push(JSON.parse(s));return s.length;},close(){this.closed=true;}};
    const send=(msg:object)=>nodes.receive(id,socket,JSON.stringify(msg));
    nodes.connect(id,socket);
    send({type:'hello',instance:crypto.randomUUID(),home,platform,harnesses:['claude']});
    return {frames,socket,send};
  }
  function start(id:string) {
    const events:any[]=[];
    const stop=new AbortController(), interrupt=new AbortController();
    const promise=nodes.turn(id,2,'claude')({
      folder:'/home/demo',model:'test',reasoning:null,resumeId:null,
      mcpRole:'specialist',mcpUrl:'http://127.0.0.1:1/mcp/2',mcpToken:'private-host-token',
      stop:stop.signal,interrupt:interrupt.signal,
      onDispatching(){events.push('dispatch');},onAccepted(){events.push('accepted');},
      onSessionId(){},onEvent(e){events.push(e);},
    },'test',[]);
    return {events,promise,stop,interrupt};
  }
  return {nodes,db,add,connect,start,pair,changes:()=>changes};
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

test('revocation survives another machine named after the first machine ID',async()=>{
  const {nodes,add}=fixture();
  const a=await add('Mac'), b=await add(a.id);
  nodes.revoke(a.id);
  expect(a.authorize()).toBeUndefined();
  expect(b.authorize()).toBe(b.id);
  expect((await add('Mac')).id).not.toBe(a.id);
});

test('revoking between upgrade and hello publishes the updated list once',async()=>{
  const {nodes,add,changes}=fixture();
  const {id}=await add('Mac');
  const before=changes();
  nodes.connect(id,{send:()=>1,close(){}});
  nodes.revoke(id);
  expect(changes()).toBe(before+1);
  expect(nodes.list()).toEqual([]);
});

for (const action of ['interrupt','stop'] as const) {
  test(action+' cannot hang even when the Node keeps sending pong',async()=>{
    const {nodes,add,connect,start}=fixture();
    const {id}=await add('Mac');
    const c=connect(id);
    const previous=harnessTiming.interruptDeadlineMs;
    try {
      harnessTiming.interruptDeadlineMs=20;
      const task=start(id);
      task[action].abort();
      c.send({type:'pong'});
      expect(c.frames.at(-1).type).toBe(action);
      const outcome=await Promise.race([task.promise.catch(()=> 'closed'),Bun.sleep(250).then(()=> 'hung')]);
      expect(outcome).toBe('closed');
      expect(c.socket.closed).toBe(true);
      expect(nodes.list()[0].online).toBe(false);
    } finally {
      harnessTiming.interruptDeadlineMs=previous;
      nodes.revoke(id);
    }
  });
}

test('некорректный id при отзыве не затрагивает сессии Host', () => {
  const { nodes } = fixture();
  const revoked: string[] = [];
  nodes.onRevoke = id => revoked.push(id);
  expect(() => nodes.revoke(null as any)).toThrow();
  nodes.revoke('missing');
  expect(revoked).toEqual([]);
});

test('после миграции отозванная машина без имени не показывает служебный идентификатор', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE nodes(id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, token_hash TEXT UNIQUE);
           INSERT INTO nodes VALUES('old','revoked/old',NULL)`);
  expect(new Nodes(db, () => {}).revoked()).toEqual([{id:'old', name:''}]);
});

test('код, токен и отзыв действуют только на своём Host', async () => {
  const a = fixture(), b = fixture();
  const {code} = a.nodes.issue('Mac');
  expect((await b.pair(code)).status).toBe(403);
  const {id, token} = await (await a.pair(code)).json();
  const request = new Request('http://localhost/node', {headers:{authorization:'Bearer '+token}});
  expect(b.nodes.authorize(request)).toBeUndefined();
  b.nodes.revoke(id);
  expect(a.nodes.authorize(request)).toBe(id);
  expect(b.nodes.list()).toEqual([]);
});

test('hello проверяет home по платформе привязанной Node', async () => {
  const { nodes, add, connect, start } = fixture();
  const { id } = await add('demo');
  const home = 'C:\\Users\\demo';
  expect(connect(id, 'linux', home).socket.closed).toBe(true);
  expect(connect(id, 'win32', '/tmp').socket.closed).toBe(true);
  const win = connect(id, 'win32', home);
  expect(nodes.list()[0]).toMatchObject({ online:true, platform:'win32', home });
  const wrong = start(id);
  await expect(wrong.promise).rejects.toThrow('Недопустимый');
  expect(wrong.events).toEqual([]);
  expect(win.frames.map(f => f.type)).toEqual(['ready']);
  nodes.disconnect(id, win.socket);
  expect(connect(id, 'darwin', '/Users/demo').frames[0].type).toBe('ready');
  nodes.revoke(id);
});
