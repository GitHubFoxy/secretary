import {installTestAC} from './test-fixtures/fast-ac';
import {expect,test} from 'bun:test';
import {chmodSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ProtocolDevices,realGrantFile} from './protocol-devices';
import {mockLg} from './fast-lg.fixture';
import {DeviceActions} from './device-actions';
import {Sessions} from './sessions';
import {openDatabase} from './database';
import {chatTranscript} from './chat';

const request='Включи вот это видео с мака на телевизоре';
function fixture(){
  const root=mkdtempSync(join(tmpdir(),'protocol-room-'));
  const file=join(root,'config');
  const config={allow:['video'],mac:crypto.randomUUID(),lg:{host:'127.0.0.1',key:'synthetic',screen:'synthetic'}};
  const save=()=>writeFileSync(file,JSON.stringify(config),{mode:0o600});
  save();
  const socket=new AbortController();
  const sample={id:'synthetic01',seconds:42,connection:socket.signal};
  const stop=new AbortController();
  const io=mockLg();
  let reads=0;
  let active=true;
  const node={async readVideo(id:string){
    if(id!==config.mac) throw Error();
    reads++;
    return {...sample};
  }};
  let writes=0;
  const transmit=io.request;
  io.request=(url,init)=>{
    if(init.body instanceof URLSearchParams && init.body.get('req0__sc')==='setPlaylist') writes++;
    return transmit(url,init);
  };
  const protocol=new ProtocolDevices(file,node,io);
  const run=()=>protocol.run(['video'],stop.signal,()=>active);
  const db=openDatabase(':memory:');
  const events:any[]=[];
  const peer=()=>{};
  const ready=Promise.withResolvers<string>();
  const sessions=new Sessions(db,{devices:new DeviceActions(protocol),deviceAccess:p=>p===peer && active,
    turns:{claude:async()=>{throw Error('Unexpected agent');}},onChange(){},async checkModel(){},
    onEvent(_,event){
      events.push(event);
      if(event.type==='owner_reply') setImmediate(()=>ready.resolve(event.text));
    }});
  sessions.load(root);
  sessions.setFastMode(true);
  const id=crypto.randomUUID();
  const send=()=>sessions.get(1).send(request, [], { inputFiles: [], clientMessageId: id, ownerInput: {peer} });
  return {root,file,config,save,sample,stop,socket,run,node,protocol,send,events,db,ready,sessions,peer,
    revoke(){active=false;},get reads(){return reads;},get writes(){return writes;},
    [Symbol.dispose](){db.close();rmSync(root,{recursive:true,force:true});}};
}

test('Протоколы через Session: одна запись, без раскрытия контекста и повтора',async()=>{
  using f=fixture();
  f.send(); f.send();
  expect(await f.ready.promise).toContain('воспроизведение с позиции Helium подтверждено');
  f.send();
  expect(f.reads).toBe(2);
  expect(f.writes).toBe(1);
  expect(f.events.filter(e=>e.type==='owner_reply')).toHaveLength(1);
  const history=JSON.stringify(f.db.query('SELECT json FROM events').values());
  expect(history).not.toContain(f.config.mac);
  expect(history).not.toContain('synthetic');
  expect(chatTranscript(f.db,1)).not.toContain(request);
});

test('До чтения проверяются права клиента, режим файла и весь план',async()=>{
  using f=fixture();
  const signal=f.stop.signal;
  for(const plan of [['video','cool'],['video','video'],['shell'],[]]){
    expect(await f.protocol.run(plan as any,signal,()=>true)).toContain('не запущена');
  }
  chmodSync(f.file,0o644);
  expect(await f.run()).toContain('не запущена');
  chmodSync(f.file,0o600);
  f.revoke();
  f.send();
  expect(await f.ready.promise).toContain('не запущена');
  expect(f.reads).toBe(0);
});

for(const mode of ['video','position','node','revoke','config','stop','disconnect']) test('Перед записью отказ при изменении '+mode,async()=>{
  using f=fixture();
  const read=f.node.readVideo.bind(f.node);
  f.node.readVideo=async id=>{
    const current=await read(id);
    if(f.reads===2){
      if(mode==='video') current.id='synthetic02';
      if(mode==='position') current.seconds+=15;
      if(mode==='node') current.connection=new AbortController().signal;
      if(mode==='config'){ f.config.allow=[]; f.save(); }
      if(mode==='revoke') f.revoke();
      if(mode==='stop') f.stop.abort();
      if(mode==='disconnect') f.socket.abort();
    }
    return current;
  };
  expect(await f.run()).not.toContain('Helium подтверждено');
  expect(f.reads).toBe(2);
  expect(f.writes).toBe(0);
});

test('Виртуальный режим не читает Mac даже с подключёнными адаптерами',async()=>{
  using f=fixture();
  const previous=process.env.SECRETARY_FAST_VIRTUAL;
  process.env.SECRETARY_FAST_VIRTUAL='1';
  try { f.sessions.load(f.root); }
  finally {
    if(previous===undefined) delete process.env.SECRETARY_FAST_VIRTUAL;
    else process.env.SECRETARY_FAST_VIRTUAL=previous;
  }
  f.send();
  expect(await f.ready.promise).toContain('Имитация');
  expect(f.reads).toBe(0);
});

test('Недоступный Mac не мешает подтверждению отдельного CLI',async()=>{
  using f=fixture();
  const ac=installTestAC(f.root);
  writeFileSync(f.file,JSON.stringify({...f.config,allow:['video','cool'],ac}));
  f.socket.abort();
  const result=await f.protocol.run(['video','cool'],f.stop.signal,()=>true);
  expect(f.writes).toBe(0);
  expect(result).toContain('нет свежих данных');
  expect(result).toContain('охлаждение подтверждено');
});

test('Отзыв во время работы CLI останавливает процесс до записи',async()=>{
  using f=fixture();
  const ac=installTestAC(f.root,500);
  writeFileSync(f.file,JSON.stringify({allow:['cool'],ac}));
  let permitted=true;
  const result=f.protocol.run(['cool'],f.stop.signal,()=>permitted);
  await Bun.sleep(100);
  permitted=false;
  expect(await result).toContain('не подтверждён');
  await Bun.sleep(550);
  expect(await Bun.file(f.root+'/cooling').exists()).toBe(false);
});

test('Несогласованный режим не читает конфигурацию и не делегирует команду',async()=>{
  using f=fixture();
  expect(realGrantFile(f.root,{SECRETARY_FAST_VIRTUAL:'0'})).toBeTruthy();
  for(const env of [{SECRETARY_FAST_VIRTUAL:'1'},{SECRETARY_FAST_SCENARIO:'slow'},{SECRETARY_TEST_LOCAL_AUDIO:'1'}]){
    const file=realGrantFile(f.root,env);
    expect(file).toBeUndefined();
    const devices=new ProtocolDevices(file,f.node,mockLg());
    expect(await devices.run(['video'],f.stop.signal,()=>true)).toContain('не запущена');
    expect(f.reads).toBe(0);
  }
});
