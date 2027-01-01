// Run in an isolated Linux network namespace. The only endpoint is this
// ephemeral Host. Never write the pairing code, credentials or frames to logs.
import {Database} from 'bun:sqlite';
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';

if(process.platform!=='linux'||process.env.CONNECT_OFFLINE!=='1')throw Error('Use isolated Linux test environment');
const root=mkdtempSync(join(tmpdir(),'connect-'));
const host=join(root,'host'),desktop=join(root,'desktop');
mkdirSync(host);mkdirSync(desktop);
const children=new Set<Bun.Subprocess>();
const sockets:WebSocket[]=[];
let step='initial';
function check(ok:unknown):asserts ok {if(!ok)throw Error('failed: '+step)}
function passed(){console.log('PASS '+step)}
async function wait(ok:()=>boolean){
  const limit=Date.now()+10000;
  while(!ok()){check(Date.now()<limit);await Bun.sleep(20)}
}
function start(home:string,args:string[],input=''){
  const child=Bun.spawn([process.execPath,...args],{cwd:home,env:{HOME:home,PATH:home,
    SECRETARY_PORT:port,SECRETARY_MCP_PORT:'0',SECRETARY_PREVIEW_PORT:'0',SECRETARY_HARNESSES:'claude'},
    stdin:new Blob([input]),stdout:'pipe',stderr:'ignore'});
  children.add(child);
  child.exited.then(()=>children.delete(child));
  return child;
}
const reserve=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});
const port=String(reserve.port);
await reserve.stop(true);
const origin='http://127.0.0.1:'+port;
const token=crypto.randomUUID().replaceAll('-','')+crypto.randomUUID().replaceAll('-','');
async function server(){
  const proc=start(host,[resolve('server/index.ts')]);
  const first=await proc.stdout.getReader().read();
  check(!first.done);
  const auth=new Database(join(host,'.secretary','auth.sqlite'));
  auth.run('INSERT OR IGNORE INTO devices VALUES (?)',[createHash('sha256').update(token).digest('hex')]);
  auth.close();
  const ws=new WebSocket(origin.replace('http','ws')+'/ws',{headers:{origin,cookie:'secretary='+token}});
  sockets.push(ws);
  const replies=new Map<string,any>();
  let list:any[]|undefined;
  ws.onmessage=e=>{
    const f=JSON.parse(String(e.data));
    if(f.type==='nodes')list=f.nodes;
    if(f.requestId)replies.set(f.requestId,f);
  };
  await wait(()=>!!list);
  return {proc,node:()=>list?.[0],async cmd(type:string,fields:object){
    const requestId=crypto.randomUUID();
    ws.send(JSON.stringify({type,requestId,...fields}));
    await wait(()=>replies.has(requestId));
    return replies.get(requestId);
  }};
}
const folder=join(desktop,'.secretary-connect'),agent=join(folder,'desktop.ts');
async function cli(args:string[],input='',expected=0){
  const p=start(desktop,[agent,...args],input);
  check(await p.exited===expected);
  return new Response(p.stdout).text();
}
try{
  step='Linux install and isolated XDG autostart';
  check(await start(desktop,[resolve('server/node-desktop.ts'),'install']).exited===0);
  check((statSync(folder).mode&0o077)===0);
  await cli(['autostart','on']);
  const entry=join(desktop,'.config/autostart/secretary-connect-desktop.desktop');
  check(readFileSync(entry,'utf8').includes('"'+agent+'" auto'));
  await cli(['autostart','off']);check(!existsSync(entry));
  passed();
  step='real Host pairing, default deny, no harness or home disclosure';
  let h=await server();
  const pair=await h.cmd('pairDesktopNode',{name:'fixture'});
  check(pair.code?.length===32);
  await cli(['pair',origin],pair.code+'\n');
  check((statSync(join(folder,'trust.sqlite')).mode&0o077)===0);
  let p=start(desktop,[agent,'run']);
  await wait(()=>h.node()?.online);
  const nodeId=h.node().id;
  const session=h.node().desktop.session;
  check(!h.node().desktop.allowed && !h.node().home && !h.node().harnesses.length);
  check((await h.cmd('desktopProbe',{nodeId,session})).type==='error');
  passed();
  step='local permission bound to Host and confirmed scratch IO';
  await cli(['allow','http://127.0.0.1:1'],'',1);
  await cli(['allow',origin]);
  await wait(()=>h.node()?.desktop?.allowed);
  check((await h.cmd('desktopProbe',{nodeId,session})).confirmed);
  check(!readdirSync(folder).some(x=>x.startsWith('probe-')));
  passed();
  step='Host restart, reconnect, persisted trust, reject old session';
  h.proc.kill();await h.proc.exited;
  h=await server();
  await wait(()=>h.node()?.desktop?.allowed);
  check(h.node().desktop.session!==session);
  check((await h.cmd('desktopProbe',{nodeId,session})).type==='error');
  const current=()=>({nodeId,session:h.node().desktop.session});
  check((await h.cmd('desktopProbe',current())).confirmed);
  passed();
  step='local deny, remote stop, auto remains paused';
  await cli(['deny']);
  await wait(()=>h.node()?.desktop?.allowed===false);
  check((await h.cmd('desktopProbe',current())).type==='error');
  check((await h.cmd('desktopStop',current())).confirmed);
  await wait(()=>p.exitCode!==null&&!h.node()?.online);
  check(JSON.parse(await cli(['status'])).paused);
  await cli(['auto']);
  passed();
  step='manual resume, local stop, revoke and clear local trust';
  p=start(desktop,[agent,'run']);
  await wait(()=>h.node()?.online);
  await cli(['stop']);
  await wait(()=>p.exitCode!==null&&!h.node()?.online);
  p=start(desktop,[agent,'run']);
  await wait(()=>h.node()?.online);
  await h.cmd('revokeNode',{nodeId});
  await wait(()=>!h.node()&&p.exitCode!==null);
  check(!JSON.parse(await cli(['status'])).paired);
  passed();
  step='audit: timestamps and fixed event types only';
  const {events}=await h.cmd('desktopAudit',{nodeId});
  check(events.some((e:any)=>e.event==='revoked') && events.some((e:any)=>e.event==='probeConfirmed'));
  check(events.every((e:any)=>Object.keys(e).sort().join()==='at,event' && typeof e.at==='number' && /^[a-zA-Z]+$/.test(e.event)));
  passed();
}finally{
  for(const ws of sockets)ws.terminate();
  const active=[...children];
  for(const p of active)p.kill('SIGKILL');
  await Promise.all(active.map(p=>p.exited));
  rmSync(root,{recursive:true,force:true});
  check(!existsSync(root)&&children.size===0);
  console.log('PASS cleanup');
}
