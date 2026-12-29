import {afterEach,expect,test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {chmodSync,symlinkSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Nodes} from './nodes';
import {connect} from './node-agent';
import {macReader} from './node-video';

const cleanup:Array<()=>void>=[];
afterEach(()=>{while(cleanup.length) cleanup.pop()!();});
function setting(key:string,value?:string) {
  const old=process.env[key];
  if(value===undefined) delete process.env[key]; else process.env[key]=value;
  cleanup.push(()=>{if(old===undefined) delete process.env[key]; else process.env[key]=old;});
}
const sample={id:'synthetic_1',seconds:42};
const signal=()=>new AbortController().signal;

async function fixture() {
  const db=new Database(':memory:');
  const nodes=new Nodes(db,()=>{});
  cleanup.push(()=>db.close());
  const body=JSON.stringify({code:nodes.issue('fixture').code});
  const response=await nodes.pair(new Request('https://host.invalid/node/pair',{
    method:'POST',headers:{'content-length':String(body.length)},body,
  }));
  const {token}=await response.json();
  const id=nodes.authorize(new Request('https://host.invalid/node',{headers:{authorization:'Bearer '+token}}))!;
  setting('SECRETARY_FAST_MAC',id);
  setting('SECRETARY_FAST_VIRTUAL');
  function channel(platform='darwin',readVideo:unknown=true) {
    const frames:any[]=[];
    const socket={send(raw:string){frames.push(JSON.parse(raw));return raw.length;},close(){}};
    const receive=(frame:object)=>nodes.receive(id,socket,JSON.stringify(frame));
    const close=()=>nodes.disconnect(id,socket);
    cleanup.push(close);
    nodes.connect(id,socket);
    receive({type:'hello',platform,readVideo,home:'/synthetic',harnesses:[]});
    return {frames,receive,close};
  }
  return {nodes,id,channel,read:(s=signal())=>nodes.readVideo(id,s)};
}

test('Host требует выбранную авторизованную Mac Node и явную capability',async()=>{
  const f=await fixture();
  for(const [platform,flag] of [['linux',true],['darwin',false],['darwin','true']] as const){
    const c=f.channel(platform,flag);
    expect(await f.read()).toBeUndefined();
    expect(c.frames.map(x=>x.type)).toEqual(['ready']);
    c.close();
  }
  setting('SECRETARY_FAST_MAC',crypto.randomUUID());
  const c=f.channel();
  expect(await f.read()).toBeUndefined();
  expect(await f.nodes.readVideo(crypto.randomUUID(),signal())).toBeUndefined();
  expect(c.frames).toHaveLength(1);
});

test('Отмена, параллельное чтение, старый сокет и отзыв не подменяют образец',async()=>{
  const f=await fixture();
  const c=f.channel();
  const controller=new AbortController();
  const first=f.read(controller.signal);
  const old=c.frames.at(-1).requestId;
  expect(await f.read()).toBeUndefined();
  controller.abort();
  expect(await first).toBeUndefined();
  expect(c.frames.at(-1)).toEqual({type:'cancelVideoRead',requestId:old});
  expect(await f.read(controller.signal)).toBeUndefined();
  const pending=f.read();
  const requestId=c.frames.at(-1).requestId;
  c.receive({type:'videoSample',requestId:old,sample});
  c.receive({type:'videoSample',requestId,sample:{...sample,extra:'ignored'}});
  const value=await pending;
  expect(value).toEqual({...sample,connection:expect.any(AbortSignal)});
  expect(value!.connection.aborted).toBe(false);
  const lost=f.read();
  c.close();
  expect(value!.connection.aborted).toBe(true);
  expect(await lost).toBeUndefined();
  const next=f.channel();
  const second=f.read();
  c.receive({type:'videoSample',requestId:next.frames.at(-1).requestId,sample});
  next.receive({type:'videoSample',requestId:next.frames.at(-1).requestId,sample:{...sample,seconds:0}});
  const current=await second;
  expect(current?.seconds).toBe(0);
  const last=f.read();
  f.nodes.revoke(f.id);
  expect(current!.connection.aborted).toBe(true);
  expect(await last).toBeUndefined();
  expect(await f.read()).toBeUndefined();
});

test('Host отвергает некорректный ответ и не доверяет времени Node',async()=>{
  const f=await fixture(), c=f.channel();
  for(const bad of [{id:'wrong'}, {seconds:-1},{seconds:1.5},{seconds:'2'},{seconds:86400}]){
    const p=f.read();
    c.receive({type:'videoSample',requestId:c.frames.at(-1).requestId,sample:{...sample,...bad}});
    expect(await p).toBeUndefined();
  }
  const p=f.read();
  const now=Date.now;
  try {
    const future=now()+3000;
    Date.now=()=>future;
    c.receive({type:'videoSample',requestId:c.frames.at(-1).requestId,sample:{...sample,capturedAt:future}});
  } finally { Date.now=now; }
  expect(await p).toBeUndefined();
});

test('Дедлайн Host отменяет чтение и не закрывает канал',async()=>{
  const f=await fixture(), c=f.channel();
  expect(await f.read()).toBeUndefined();
  expect(c.frames.map(x=>x.type)).toEqual(['ready','readVideo','cancelVideoRead']);
  expect(f.nodes.list()[0].online).toBe(true);
});

function helper(body:string) {
  const dir=mkdtempSync(join(tmpdir(),'synthetic-ax-'));
  cleanup.push(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'reader');
  writeFileSync(path,'#!/bin/sh\n'+body,{mode:0o700});
  setting('SECRETARY_FAST_AX',path);
}

test('AX требует локального разрешения, обрезает лишние поля и скрывает диагностику',async()=>{
  setting('SECRETARY_FAST_AX');
  setting('SECRETARY_FAST_VIRTUAL');
  const replies:any[]=[];
  const send=(frame:object)=>replies.push(frame);
  expect(macReader(send,'darwin')).toBeUndefined();
  setting('SECRETARY_FAST_AX','reader');
  expect(macReader(send,'darwin')).toBeUndefined();
  helper('echo invalid');
  expect(macReader(send,'linux')).toBeUndefined();
  setting('SECRETARY_FAST_VIRTUAL','1');
  expect(macReader(send,'darwin')).toBeUndefined();
  setting('SECRETARY_FAST_VIRTUAL');
  for(const body of ['echo invalid','echo private >&2; exit 1','head -c 1024 /dev/zero']){
    helper(body);
    const requestId=crypto.randomUUID();
    await macReader(send,'darwin')!.read(requestId);
    expect(JSON.stringify(replies.pop())).toBe(JSON.stringify({type:'videoSample',requestId}));
  }
});

test('Эмулятор WebSocket связывает настоящие Node Agent, AX-подпроцесс и Host',async()=>{
  const f=await fixture();
  helper(`test "$#" = 0 && test -z "$SECRETARY_FAST_MAC" || exit 1
echo '${JSON.stringify({...sample,extra:'ignored'})}'`);
  const original=globalThis.WebSocket;
  const platform=process.platform;
  let ws:Channel;
  const frames:any[]=[];
  class Channel {
    static OPEN=1;
    readyState=1;
    onopen!:()=>void;
    onmessage!:(e:{data:string})=>void;
    constructor(){ws=this;}
    send(data:string){frames.push(JSON.parse(data));f.nodes.receive(f.id,host,data);}
    terminate(){f.nodes.disconnect(f.id,host);}
  }
  const host={send(data:string){ws.onmessage({data});return data.length;},close(){}};
  const stop=new AbortController();
  f.nodes.connect(f.id,host);
  try {
    Object.defineProperty(process,'platform',{value:'darwin'});
    globalThis.WebSocket=Channel as unknown as typeof WebSocket;
    const finished=connect({},'wss://host.invalid/node',crypto.randomUUID(),crypto.randomUUID(),()=>false,stop.signal);
    ws!.onopen();
    expect(frames[0].readVideo).toBe(true);
    const result=await f.read();
    expect(result?.id).toBe(sample.id);
    expect(result?.seconds).toBe(sample.seconds);
    expect(frames[1].sample).toEqual(sample);
    stop.abort();
    expect(await finished).toBe(true);
    expect(result!.connection.aborted).toBe(true);
  } finally {
    stop.abort();
    globalThis.WebSocket=original;
    Object.defineProperty(process,'platform',{value:platform});
    f.nodes.disconnect(f.id,host);
  }
});

test('Отзыв или отмена после приёма кадра до выдачи результата запрещают чтение',async()=>{
  for (const mode of ['revoke','abort','disable']){
    const f=await fixture(), c=f.channel();
    const controller=new AbortController();
    const result=f.read(controller.signal);
    c.receive({type:'videoSample',requestId:c.frames.at(-1).requestId,sample});
    if (mode==='revoke') f.nodes.revoke(f.id);
    if (mode==='abort') controller.abort();
    if (mode==='disable') setting('SECRETARY_FAST_MAC');
    expect((await result)===undefined).toBe(true);
  }
});

test('Отмена завершает зависший AX без ответа и не относится к соседнему запросу',async()=>{
  setting('SECRETARY_FAST_VIRTUAL');
  helper('exec sleep 10');
  const sent:object[]=[];
  const reader=macReader(send=>sent.push(send),'darwin')!;
  const id=crypto.randomUUID();
  const reading=reader.read(id);
  reader.cancel(crypto.randomUUID());
  await reader.read(id);
  const other=crypto.randomUUID();
  await reader.read(other);
  expect(sent).toEqual([{type:'videoSample',requestId:other}]);
  reader.cancel(id);
  await reading;
  expect(sent).toHaveLength(1);
},1500);

test('AX не запускает ссылку и программу с записью для группы',async()=>{
  setting('SECRETARY_FAST_VIRTUAL');
  helper(`echo '${JSON.stringify(sample)}'`);
  const path=process.env.SECRETARY_FAST_AX!;
  symlinkSync(path,path+'.link');
  for(const file of [path+'.link',path]){
    if(file===path) chmodSync(path,0o770);
    setting('SECRETARY_FAST_AX',file);
    const sent:any[]=[];
    const requestId=crypto.randomUUID();
    await macReader(frame=>sent.push(frame),'darwin')!.read(requestId);
    expect(sent).toEqual([{type:'videoSample',requestId,sample:undefined}]);
  }
});
