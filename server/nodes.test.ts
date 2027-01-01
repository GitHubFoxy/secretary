import {homedir} from 'node:os';
import {existsSync,rmSync} from 'node:fs';
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { connect as connectAgent } from './node-agent';
import { harnessTiming, type Steer, type TurnOptions } from './harness';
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
  function start(id:string,onSteer?:TurnOptions['onSteer']) {
    const events:any[]=[];
    const stop=new AbortController(), interrupt=new AbortController();
    const promise=nodes.turn(id,2,'claude')({
      onSteer,folder:'/home/demo',model:'test',reasoning:null,resumeId:null,
      mcpRole:'specialist',mcpUrl:'http://127.0.0.1:1/mcp/2',mcpToken:'private-host-token',
      stop:stop.signal,interrupt:interrupt.signal,
      onDispatching(){events.push('dispatch');},onAccepted(){events.push('accepted');},
      onSessionId(){},onEvent(e){events.push(e);},onPreview(text){events.push(text);},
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
test('steer через WebSocket выполняется один раз и подтверждается только исполнителем', async () => {
  const {nodes,add,start}=fixture();
  const {id,token}=await add('Remote');
  const online=Promise.withResolvers<void>();
  const ready=Promise.withResolvers<Steer>();
  const entered=Promise.withResolvers<void>();
  const accept=Promise.withResolvers<'accepted'>();
  const calls:string[]=[];
  const requests:string[]=[];
  const controller=new AbortController();
  const socket={send:(_data:string)=>0,close:()=>{}};
  const host=Bun.serve({
    hostname:'127.0.0.1',port:0,
    fetch(req,server) {
      if (nodes.authorize(req)===id && server.upgrade(req)) return;
      return new Response(null,{status:403});
    },
    websocket:{
      open(ws) {
        nodes.connect(id,socket);
        socket.send=data=>{
          const frame=JSON.parse(data);
          if (frame.type==='steer') {
            requests.push(frame.messageId);
            duplicate=()=>ws.send(data);
          }
          return ws.send(data);
        };
        socket.close=()=>ws.close();
      },
      message(ws,data) {
        nodes.receive(id,socket,data);
        if (JSON.parse(String(data)).type==='hello') online.resolve();
      },
      close(ws) { nodes.disconnect(id,socket); },
    },
  });
  let duplicate:()=>void;
  const agent=connectAgent({claude:async o=>{
    o.onSteer!(async (text,dispatch)=>{
      dispatch();
      calls.push(text);
      if (text==='reject') return 'rejected';
      if (text==='lost') throw new Error('lost');
      entered.resolve();
      return accept.promise;
    });
    o.onAccepted();
    await new Promise<void>(resolve=>o.stop.addEventListener('abort',()=>resolve()));
    return false;
  }},String(host.url).replace('http:', 'ws:'),token,'test',()=>true,controller.signal);
  try {
    await online.promise;
    const folder=homedir()+"/arg-"+crypto.randomUUID();
    try {
      await nodes.prepareFolder(id,folder);
      expect(existsSync(folder)).toBe(true);
      await nodes.prepareFolder(id,folder);
      await expect(nodes.prepareFolder(id,folder+"/../blocked")).rejects.toThrow();
    } finally { rmSync(folder,{recursive:true,force:true}); }
    const changes:(Steer|null)[]=[];
    const turn=start(id,send=>{
      changes.push(send);
      if (send) ready.resolve(send);
    });
    const send=await ready.promise;
    expect(turn.events).toEqual(['dispatch','accepted']);
    await expect(send('blocked',()=>{throw new Error('blocked');})).rejects.toThrow('blocked');
    let settled=false;
    const result=send('first',()=>turn.events.push('sending')).finally(()=>{settled=true;});
    expect(turn.events.at(-1)).toBe('sending');
    await entered.promise;
    duplicate!();
    expect(await send('reject',()=>{})).toBe('rejected');
    expect(settled).toBe(false);
    accept.resolve('accepted');
    expect(await result).toBe('accepted');
    await expect(send('lost',()=>{})).rejects.toThrow('delivery_uncertain');
    expect(calls).toEqual(['first','reject','lost']);
    expect(new Set(requests).size).toBe(3);
    const pending=send('pending',()=>{});
    const outcome=Promise.allSettled([turn.promise,pending]);
    nodes.revoke(id);
    const [finished,delivery]=await outcome;
    expect(finished.status).toBe('rejected');
    expect(delivery).toEqual({status:'rejected',reason:new Error('delivery_uncertain')});
    expect(changes).toEqual([send,null]);
  } finally {
    controller.abort();
    host.stop(true);
    await agent;
  }
});

for (const end of ['revoke','disconnect','finish','interrupt']) {
  test('steer игнорирует устаревшие подтверждения и закрывается при '+end,async()=>{
    const {nodes,add,connect,start}=fixture();
    const {id}=await add('Remote');
    const c=connect(id);
    const changes:(Steer|null)[]=[];
    const turn=start(id,send=>changes.push(send));
    const {turnId}=c.frames.at(-1);
    let seq=0;
    const emit=(type:string,data:object={})=>c.send({turnId,type,seq:++seq,...data});
    emit('steerReady',{ready:true});
    expect(changes).toHaveLength(0);
    emit('accepted');
    emit('steerReady',{ready:true});
    const old=changes.at(-1)!;
    const first=old('one',()=>{});
    const ack={messageId:c.frames.at(-1).messageId,status:'accepted'};
    emit('steerResult',ack);
    expect(await first).toBe('accepted');
    emit('steerReady',{ready:false});
    emit('steerReady',{ready:true});
    expect(await old('stale',()=>{throw new Error();})).toBe('rejected');
    const send=changes.at(-1)!;
    const pending=send('two',()=>{});
    const late={...ack,messageId:c.frames.at(-1).messageId};
    emit('steerResult',ack);
    const outcome=Promise.allSettled([turn.promise,pending]);
    if (end==='revoke') nodes.revoke(id);
    if (end==='disconnect') nodes.disconnect(id,c.socket);
    if (end==='interrupt') turn.interrupt.abort();
    if (end==='finish') emit('finish',{ok:true});
    emit('steerResult',late);
    emit('steerReady',{ready:true});
    if (end==='interrupt') emit('finish',{ok:false});
    const [finished,delivery]=await outcome;
    expect(delivery).toEqual({status:'rejected',reason:new Error('delivery_uncertain')});
    expect(changes).toEqual([old,null,send,null]);
    expect(await send('late',()=>{throw new Error();})).toBe('rejected');
    if (end==='finish' || end==='interrupt') expect(finished).toEqual({status:'fulfilled',value:end==='finish'});
    else expect(finished.status).toBe('rejected');
    nodes.disconnect(id,c.socket);
  });
}

test('Node передаёт снимки ответа только для принятого хода, повтор seq игнорируется', async () => {
  const {nodes,add,connect,start}=fixture();
  const a=await add('Linux');
  const c=connect(a.id);
  const {events,promise}=start(a.id);
  const {turnId,preview}=c.frames.at(-1);
  expect(preview).toBe(true);
  c.send({turnId,type:'preview',text:'рано',seq:1});
  c.send({turnId,type:'accepted',seq:2});
  const chunk={turnId,type:'preview',text:'ответ',seq:3};
  c.send(chunk);
  c.send(chunk);
  c.send({turnId,type:'preview',text:null,seq:4});
  c.send({turnId,type:'finish',seq:5,ok:true});
  expect(await promise).toBe(true);
  expect(events).toEqual(['dispatch','accepted','ответ',null]);
  nodes.revoke(a.id);
});

test('Старая Node не подтверждает создание новой папки',async()=>{
  const {nodes,connect,add}=fixture();
  const {id}=await add('Old');
  const {socket}=connect(id);
  try {await expect(nodes.prepareFolder(id,'/home/demo/arg')).rejects.toThrow('обновите');}
  finally {nodes.disconnect(id,socket);}
});

test('Node Codex: фото только в своём ходе, без копий в событиях и повторного запуска', async()=>{
  const {nodeTurns}=await import('./node-turns');
  const {nodes,add,connect}=fixture();
  const {id}=await add('Mac');
  const old=connect(id);
  const image={type:'image/png' as const,data:'iVBORw0KGgo='};
  const calls:any[]=[],seen=new Set<string>(),events:any[]=[];
  const opts={folder:'/home/demo',model:'test',reasoning:null,resumeId:null,
    stop:new AbortController().signal,interrupt:new AbortController().signal,
    onDispatching(){},onAccepted(){events.push('accepted')},onSessionId(){},onEvent(e:any){events.push(e)}};
  const run=nodes.turn(id,2,'codex');
  await expect(run(opts,'x',[image])).rejects.toThrow();
  nodes.disconnect(id,old.socket);

  nodes.connect(id,old.socket);
  nodes.receive(id,old.socket,JSON.stringify({type:'hello',platform:'linux',home:'/home/demo',harnesses:['codex'],codexImages:true}));
  expect(nodes.list()[0].maxImages).toBe(4);
  for (const count of [5,20,21]) await expect(run(opts,'замена Node',Array(count).fill(image))).rejects.toThrow('4');
  nodes.disconnect(id,old.socket);
  const socket={send(data:string){
    const frame=JSON.parse(data);
    if(frame.type==='start'){turns.receive(frame);turns.receive(frame)}
    return data.length;
  },close(){}};
  const turns=nodeTurns({codex:async(o,text,images)=>{
    calls.push({text,images});
    o.onAccepted();
    o.onEvent({method:'item/started',params:{item:{type:'userMessage',images}}});
    o.onEvent({method:'turn/completed',params:{turn:{status:'completed',items:[{type:'userMessage',images}]}}});
    return true;
  }},key=>{if(seen.has(key))return false;seen.add(key);return true},frame=>nodes.receive(id,socket,JSON.stringify(frame)));
  nodes.connect(id,socket);
  nodes.receive(id,socket,JSON.stringify({type:'hello',platform:'darwin',home:'/Users/demo',harnesses:['codex'],codexImages:true,maxImages:20}));
  try {
    expect(nodes.list()[0].maxImages).toBe(20);
    for(const bad of [Array(21).fill(image),[{...image,data:'AA=='}],[{...image,originalId:crypto.randomUUID()}],[{...image,video:{seconds:2,time:0}}]])
      await expect(run(opts,'bad',bad)).rejects.toThrow();
    const photos=Array.from({length:20},(_,i)=>({...image,data:Buffer.from([137,80,78,71,13,10,26,10,i]).toString('base64')}));
    expect(await run(opts,'пять',photos.slice(0,5))).toBe(true);
    expect(await run(opts,'снимки',photos)).toBe(true);
    expect(await nodes.turn(id,3,'codex')(opts,'текст',[])).toBe(true);
    expect(calls).toEqual([{text:'пять',images:photos.slice(0,5)},{text:'снимки',images:photos},{text:'текст',images:[]}]);
    expect(events[0]).toBe('accepted');
    expect(events[1].params.turn).toEqual({status:'completed',items:[]});
    expect(JSON.stringify(events)).not.toContain(photos[0].data);
  } finally {nodes.disconnect(id,socket);await turns.shutdown()}
  expect(nodes.list()[0].maxImages).toBeUndefined();
});

test('Mac permissions bound to capable link and a single request',async()=>{
  const {nodes,add,connect}=fixture();
  const {id}=await add('Mac');
  const peer={};
  const request=(session:string, action:string)=>nodes.macPermissions(id,session,action,peer,'test');
  const old=connect(id,'darwin','/Users/demo');
  await expect(request('','check')).rejects.toThrow();
  nodes.disconnect(id,old.socket);
  const frames:any[]=[];
  const socket={send(raw:string){frames.push(JSON.parse(raw));return raw.length},close(){}};
  const send=(value:object)=>nodes.receive(id,socket,JSON.stringify(value));
  nodes.connect(id,socket);
  send({type:'hello',platform:'darwin',macPermissions:true,home:'/Users/demo',harnesses:[]});
  const session=nodes.list()[0].macSession!;
  await expect(request('other','next')).rejects.toThrow();
  await expect(request(session,'shell')).rejects.toThrow();
  const pending=request(session,'check');
  const {requestId}=frames.at(-1);
  send({type:'macAccess',requestId:'old',access:{accessibility:true,screen:true}});
  await expect(request(session,'next')).rejects.toThrow();
  send({type:'macAccess',requestId,access:{accessibility:true,screen:false,extra:'ignored'}});
  expect(await pending).toEqual({accessibility:true,screen:false});
  const stopped=request(session,'next');
  const sent=frames.at(-1);
  nodes.cancelPermissions({},'test');
  nodes.cancelPermissions(peer,'other');
  expect(frames.at(-1)).toBe(sent);
  nodes.cancelPermissions(peer,'test');
  expect(frames.at(-1)).toEqual({type:'cancelMacPermissions',requestId:sent.requestId});
  await expect(stopped).rejects.toThrow();
  const next=request(session,'next');
  send({type:'macAccess',requestId:sent.requestId,access:{accessibility:true,screen:true}});
  nodes.revoke(id);
  await expect(next).rejects.toThrow();
});

test('VM привязана к родителю, спит без потери маршрута и возобновляется по заданию', async()=>{
  const {nodes,add,db}=fixture();
  const {id}=await add('MacBook');
  const frames:any[]=[];
  const socket={send(data:string){frames.push(JSON.parse(data));return data.length},close(){}};
  const send=(message:object)=>nodes.receive(id,socket,JSON.stringify(message));
  const connect=()=>{
    nodes.connect(id,socket);
    send({type:'hello',platform:'darwin',home:'/Users/me',harnesses:['codex'],
      backgroundVM:true,macPermissions:true,codexImages:true,maxImages:20});
  };
  connect();
  expect(nodes.list()[0]).toMatchObject({vmState:'available',maxImages:20});
  const macSession=nodes.list()[0].macSession;
  expect(macSession).toBeTruthy();
  nodes.configureVM(id,true);
  expect(frames.at(-1)).toMatchObject({type:'configureVM',enabled:true});
  const guest=nodes.list()[1];
  expect(guest).toMatchObject({parentNodeId:id,name:'MacBook VM',home:'/workspace',platform:'linux',maxImages:0});
  expect(guest.macSession).toBeUndefined();
  expect(()=>nodes.issue('MacBook VM')).toThrow();
  expect(()=>nodes.configureVM(guest.id,true)).toThrow();
  send({type:'vmStatus',state:'running'});
  nodes.disconnect(id,socket);
  expect(nodes.list()[1].online).toBe(false);
  connect();
  expect(frames.at(-1)).toMatchObject({type:'ready',backgroundVM:true});
  expect(nodes.list()[0].macSession).not.toBe(macSession);
  expect(nodes.list()[1].online).toBe(false);
  send({type:'vmStatus',state:'stopped'});
  expect(nodes.list()[1]).toMatchObject({id:guest.id,online:true,vmState:'stopped'});
  await nodes.prepareFolder(guest.id,'/workspace');
  await expect(nodes.prepareFolder(guest.id,'/Users/me')).rejects.toThrow();
  const turn=nodes.turn(guest.id,9,'codex')({
    folder:'/workspace',model:'test',reasoning:null,resumeId:null,
    interrupt:new AbortController().signal,stop:new AbortController().signal,
    onAccepted(){},onDispatching(){},onSessionId(){},onEvent(){}
  },'ps',[]);
  const start=frames.at(-1);
  expect(start).toMatchObject({type:'start',vm:true,text:'ps'});
  expect(()=>nodes.configureVM(id,false)).toThrow();
  send({type:'accepted',turnId:start.turnId,seq:1});
  send({type:'finish',turnId:start.turnId,seq:2,ok:true});
  expect(await turn).toBe(true);
  nodes.configureVM(id,false);
  send({type:'vmStatus',state:'error',error:'stop failed'});
  send({type:'vmStatus',state:'running'});
  expect(nodes.list()[1]).toMatchObject({online:false,vmState:'stopping',vmError:'stop failed'});
  expect(nodes.list()[0]).toMatchObject({online:true,maxImages:20,macSession:expect.any(String)});
  expect(()=>nodes.configureVM(id,true)).toThrow('отключения');
  nodes.configureVM(id,false);
  send({type:'vmStatus',state:'stopped'});
  expect(nodes.list()[1].vmState).toBe('stopping');
  send({type:'vmStatus',state:'disabled'});
  expect(nodes.list()).toHaveLength(1);
  nodes.configureVM(id,true);
  expect(nodes.list()[1].id).toBe(guest.id);
  nodes.revoke(id);
  expect(nodes.list()).toHaveLength(0);
  db.close();
});

test('разрыв до disabled: после переподключения и перезапуска Host повторяет отключение и блокирует VM', async()=>{
  const {db,add,nodes}=fixture();
  const {id}=await add('Mac');
  const guest=id+'/vm';
  const connect=(host:Nodes)=>{
    const frames:any[]=[];
    const socket={send(data:string){frames.push(JSON.parse(data));return data.length},close(){}};
    const send=(state:string)=>host.receive(id,socket,JSON.stringify({type:'vmStatus',state}));
    host.connect(id,socket);
    host.receive(id,socket,JSON.stringify({type:'hello',platform:'darwin',home:'/Users/me',harnesses:['codex'],backgroundVM:true}));
    return {frames,send,close:()=>host.disconnect(id,socket)};
  };
  const initial=connect(nodes);
  nodes.configureVM(id,true);
  initial.send('running');
  nodes.configureVM(id,false);
  initial.send('stopped');
  initial.close();

  for (const restart of [false,true]) {
    const host=restart ? new Nodes(db,()=>{}) : nodes;
    expect(host.list()[1]).toMatchObject({id:guest,vmState:'stopping',online:false});
    const link=connect(host);
    try {
      expect(link.frames).toEqual([{type:'ready',backgroundVM:false},{type:'configureVM',enabled:false}]);
      initial.send('disabled');
      for (const state of ['running','stopped']) {
        link.send(state);
        expect(host.list()[1]).toMatchObject({vmState:'stopping',online:false});
      }
      expect(host.list()[0]).toMatchObject({online:true,vmState:'stopping'});
      expect(()=>host.configureVM(id,true)).toThrow('отключения');
      await expect(host.prepareFolder(guest,'/workspace')).rejects.toThrow();
      await expect(host.turn(guest,9,'codex')({
        folder:'/workspace',model:'test',reasoning:null,resumeId:null,
        interrupt:new AbortController().signal,stop:new AbortController().signal,
        onAccepted(){},onDispatching(){},onSessionId(){},onEvent(){}
      },'ps',[])).rejects.toThrow('недоступны');
      expect(link.frames.some(frame=>frame.type==='start')).toBe(false);
      if (restart) link.send('disabled');
    } finally { link.close(); }
  }
  const restored=new Nodes(db,()=>{});
  const final=connect(restored);
  try {
    expect(final.frames).toEqual([{type:'ready',backgroundVM:false}]);
    expect(restored.list()).toHaveLength(1);
    expect(restored.list()[0].vmState).toBe('available');
  } finally { final.close(); db.close(); }
});
