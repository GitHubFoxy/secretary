import {installTestAC} from '../server/test-fixtures/fast-ac';
// Run only via scripts/bench-protocol-devices.sh, without networking or a Host HOME.
import assert from 'node:assert/strict';
import {writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {DeviceActions} from '../server/device-actions';
import {ProtocolDevices} from '../server/protocol-devices';
import {mockLg} from '../server/fast-lg.fixture';
import {videoLink} from '../server/node-video';
import {Sessions} from '../server/sessions';
import {openDatabase} from '../server/database';

assert.equal(process.env.DEVICE_SANDBOX,'offline');
assert.equal(process.env.HOME,'/tmp/home');
const n=Number(Bun.argv[2]??30);
assert(Number.isSafeInteger(n) && n>=30);
const cases=[
  ['video','Включи вот это видео с мака на телевизоре'],
  ['cool','Включи кондиционер'],
  ['both','Включи вот это видео с мака на телевизоре и кондиционер а то жарко'],
] as const;
async function trial(text:string,scenario:string,virtual:boolean){
  const root=mkdtempSync('/tmp/bench-');
  const db=openDatabase(':memory:');
  const socket=videoLink((data:any)=>{
    assert.equal(data.type,'readVideo');
    queueMicrotask(()=>socket.receive(data.requestId,{id:'synthetic01',seconds:42}));
  });
  const io=mockLg();
  assert(io?.connect && io.request);
  const transmit=io.request;
  let writes=0;
  io.request=async(url,init)=>{
    if(init.body instanceof URLSearchParams && init.body.get('req0__sc')==='setPlaylist'){
      writes++;
      await Bun.sleep(60);
    }
    return transmit(url,init);
  };
  const path=installTestAC(root,40);
  const file=root+'/config';
  writeFileSync(file,JSON.stringify({allow:['cool','video'],ac:path,mac:'synthetic',
    lg:{host:'127.0.0.1',key:'synthetic',screen:'synthetic'}}),{mode:0o600});
  try{
    const peer=()=>{};
    const done=Promise.withResolvers<number>();
    let replies=0;
    const protocol=new ProtocolDevices(file,{readVideo:(_,signal)=>socket.read(signal)},io);
    const sessions=new Sessions(db,{devices:new DeviceActions(protocol),deviceAccess:p=>p===peer,
      turns:{claude:async()=>{done.reject(Error('Unexpected delegation'));return false;}},
      onChange(){},async checkModel(){},onEvent(_,event){
        if(event.type!=='owner_reply') return;
        const end=performance.now();
        replies++;
        assert.equal(event.text.startsWith('Имитация.'),virtual);
        if(scenario!=='cool') assert(event.text.includes('Helium подтверждено'));
        if(scenario!=='video') assert(event.text.includes('охлаждение подтверждено'));
        done.resolve(end);
      }});
    process.env.SECRETARY_FAST_VIRTUAL=virtual?'1':'0';
    process.env.SECRETARY_FAST_ALLOW='video,cool';
    sessions.load(root);
    sessions.setFastMode(true);
    const id=crypto.randomUUID();
    const send=()=>sessions.get(1).send(text, [], { inputFiles: [], clientMessageId: id, ownerInput: {peer} });
    const start=performance.now();
    send();
    const end=await done.promise;
    send();
    await Bun.sleep(0);
    assert.equal(replies,1);
    assert.equal(writes,Number(!virtual && scenario!=='cool'));
    assert.equal(await Bun.file(root+'/cooling').exists(),!virtual && scenario!=='video');
    return end-start;
  }finally{socket.close();db.close();rmSync(root,{recursive:true,force:true});}
}
for(const [scenario,text] of cases){
  const series={virtual:[] as number[],protocol:[] as number[]};
  for(let i=0;i<n;i++){
    for(const mode of i%2?['virtual','protocol'] as const:['protocol','virtual'] as const)
      series[mode].push(await trial(text,scenario,mode==='virtual'));
  }
  for(const [mode,ms] of Object.entries(series)){
    const sorted=ms.toSorted((a,b)=>a-b);
    console.log(JSON.stringify({scenario,mode,n,p50:sorted[Math.ceil(n*.5)-1],p95:sorted[Math.ceil(n*.95)-1],ms}));
  }
}
