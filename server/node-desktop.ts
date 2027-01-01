// Standalone Bun CLI. Installation copies just this file, without Host code or harnesses.
import {Database} from 'bun:sqlite';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {chmodSync,copyFileSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';

const root=join(homedir(),'.secretary-connect');
const installed=join(root,'desktop.ts');
const windows=process.platform==='win32';
const uuid=(s:unknown):s is string=>typeof s==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(s);
const usage='bun server/node-desktop.ts install | pair <origin> | allow <origin> | deny | status | run | stop | forget | autostart on|off';
type State={host:string;id:string;token:string;allowed:number;paused:number;epoch:number};

function origin(value:string){
  const u=new URL(value);
  if(u.username||u.password||u.pathname!=='/'||u.hash||u.search||
    !(u.protocol==='https:'||u.protocol==='http:'&&['127.0.0.1','[::1]','localhost'].includes(u.hostname)))throw Error();
  return u.origin;
}

async function code(){
  const input=process.stdin;
  if(!input.isTTY)return (await Bun.stdin.text()).trim();
  process.stderr.write('Одноразовый код Connect: ');
  const raw=input.isRaw;
  input.setRawMode(true);
  try{
    let value='';
    for await(const part of input)for(const c of part.toString()){
      if(c==='\r'||c==='\n')return value.trim();
      if(c==='\x03'||c==='\x04'||value.length>64)throw Error();
      if(c==='\x7f'||c==='\b')value=value.slice(0,-1);
      else value+=c;
    }
    throw Error();
  }finally{input.setRawMode(raw);input.pause();console.error()}
}

async function pair(db:Database,host:string){
  const value=await code();
  if(!/^[a-f0-9]{32}$/.test(value))throw Error();
  const response=await fetch(host+'/node/pair',{method:'POST',redirect:'error',
    headers:{'content-type':'application/json'},body:JSON.stringify({code:value,mode:'desktop'}),
    signal:AbortSignal.timeout(10000)});
  if(!response.ok)throw Error();
  const {mode,id,token}=await response.json();
  if(mode!=='desktop'||!uuid(id)||typeof token!=='string'||token.length!==72||
     !uuid(token.slice(0,36))||!uuid(token.slice(36)))throw Error();
  db.run('INSERT INTO trust VALUES(1,?,?,?,0,0,0)',[host,id,token]);
  console.log('Сопряжено. Локальное разрешение выключено.');
}

function autostart(on:boolean){
  if(on&&!existsSync(installed))throw Error();
  const args=[process.execPath,installed];
  if(args.some(s=>/["\r\n]/.test(s)))throw Error();
  if(windows){
    // HKCU only. No shell, elevated task or system service.
    const reg=join(process.env.SystemRoot??'C:\\Windows','System32','reg.exe');
    const key='HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
    const value=args.map(s=>'"'+s+'"').join(' ')+' auto';
    if(on&&value.length>260)throw Error();
    const result=Bun.spawnSync([reg,on?'add':'delete',key,'/v','SecretaryConnectDesktop',
      ...(on?['/t','REG_SZ','/d',value]:[]),'/f'],{stdout:'ignore',stderr:'ignore'});
    if(result.exitCode!==0)throw Error();
  }else{
    const dir=join(process.env.XDG_CONFIG_HOME||join(homedir(),'.config'),'autostart');
    const path=join(dir,'secretary-connect-desktop.desktop');
    if(!on){rmSync(path,{force:true});return}
    if(args.some(s=>!/^[/a-zA-Z0-9._ +()-]+$/.test(s)))throw Error();
    mkdirSync(dir,{recursive:true,mode:0o700});
    writeFileSync(path,['[Desktop Entry]','Type=Application','Name=Secretary Connect Desktop',
      'Exec='+args.map(s=>'"'+s+'"').join(' ')+' auto','Terminal=false',''].join('\n'),{mode:0o600,flag:'wx'});
  }
}

// No paths, programs, clipboard or screen data come from the peer.
function probe(){
  const dir=mkdtempSync(join(root,'probe-'));
  try{
    const path=join(dir,'check');
    const marker=crypto.randomUUID();
    writeFileSync(path,marker,{flag:'wx',mode:0o600});
    return readFileSync(path,'utf8')===marker;
  }finally{rmSync(dir,{recursive:true,force:true})}
}

async function connect(initial:State,current:()=>State|null,pause:()=>void,signal:AbortSignal){
  const ws=new WebSocket(initial.host.replace(/^http/,'ws')+'/node',
    {headers:{Authorization:'Bearer '+initial.token}});
  const done=Promise.withResolvers<boolean>();
  let ready=false,closed=false,allowed=false,last=Date.now();
  function close(){
    if(closed)return;
    closed=true;
    clearInterval(timer);
    signal.removeEventListener('abort',close);
    ws.terminate();
    done.resolve(ready);
  }
  function send(frame:object){ws.send(JSON.stringify(frame))}
  function refresh(){
    const state=current();
    if(!state||Date.now()-last>=13000){close();return false}
    if(allowed!==!!state.allowed){
      allowed=!!state.allowed;
      if(ready)send({type:'desktopAccess',allowed});
    }
    return true;
  }
  const timer=setInterval(()=>{try{refresh()}catch{close()}},250);
  signal.addEventListener('abort',close,{once:true});
  ws.onerror=ws.onclose=close;
  ws.onopen=()=>{
    try{
      if(refresh())send({type:'hello',platform:process.platform,capability:'workspaceProbe',allowed});
    }catch{close()}
  };
  ws.onmessage=({data})=>{
    try{
      if(closed||!refresh()||typeof data!=='string'||data.length>512)return close();
      const frame=JSON.parse(data);
      if(!ready){
        if(frame.type!=='ready'||frame.capability!=='workspaceProbe')return close();
        ready=true;
        last=Date.now();
        send({type:'desktopAccess',allowed});
        return;
      }
      if(frame.type==='ping'){last=Date.now();send({type:'pong'});return}
      const {type,requestId}=frame;
      if(!uuid(requestId)||Object.keys(frame).length!==2)return close();
      if(type==='desktopStop'){
        pause();
        send({type:'desktopResult',requestId,ok:true});
        ws.close(1000);
      }else if(type==='desktopProbe'){
        const ok=allowed&&probe()&&!!current()?.allowed;
        send({type:'desktopResult',requestId,ok});
      }else close();
    }catch{close()}
  };
  return done.promise;
}

type Binding=Pick<State,'id'|'epoch'>;
export function startupTrust(db:Database,observed:Binding|null,auto:boolean){
  if(!observed)return null;
  // stop advances epoch and a new pairing can reuse epoch zero under a different id.
  const sql=auto?'SELECT * FROM trust WHERE id=? AND epoch=? AND paused=0':
    'UPDATE trust SET paused=0 WHERE id=? AND epoch=? RETURNING *';
  return db.query(sql).get(observed.id,observed.epoch) as State|null;
}

async function run(db:Database,observed:Binding|null,auto:boolean){
  const lock=new Database(join(root,'agent.lock'));
  const controller=new AbortController();
  const stop=()=>controller.abort();
  process.on('SIGINT',stop);
  process.on('SIGTERM',stop);
  try{
    lock.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS locked(id INTEGER); COMMIT');
    const initial=startupTrust(db,observed,auto);
    if(!initial){if(auto)return;throw Error()}
    origin(initial.host);
    const current=()=>db.query('SELECT * FROM trust WHERE id=? AND paused=0 AND epoch=?').get(initial.id,initial.epoch) as State|null;
    const pause=()=>db.run('UPDATE trust SET paused=1,epoch=epoch+1 WHERE id=?',[initial.id]);
    const {signal}=controller;
    let backoff=500;
    while(!signal.aborted&&current()){
      const ready=await connect(initial,current,pause,signal);
      if(signal.aborted||!current())break;
      if(ready)backoff=500;
      else{
        const response=await fetch(initial.host+'/node',{method:'HEAD',redirect:'manual',
          headers:{Authorization:'Bearer '+initial.token},signal:AbortSignal.any([signal,AbortSignal.timeout(4000)])}).catch(()=>null);
        if(response?.status===401||response?.status===403){
          db.run('DELETE FROM trust WHERE id=?',[initial.id]);
          console.error('Host отозвал доступ. Нужно новое сопряжение.');
          return;
        }
      }
      for(let ms=0;ms<backoff&&!signal.aborted&&current();ms+=250)await sleep(250);
      backoff=Math.min(30000,2*backoff);
    }
  }finally{
    process.off('SIGINT',stop);process.off('SIGTERM',stop);
    lock.close();
  }
}

async function main(){
  if(!windows&&process.platform!=='linux')throw Error();
  const [cmd,arg,...extra]=Bun.argv.slice(2);
  if(extra.length||!cmd)throw Error();
  mkdirSync(root,{recursive:true,mode:0o700});
  const dir=lstatSync(root);
  if(!dir.isDirectory()||(!windows&&(dir.uid!==process.getuid?.()||(dir.mode&0o077))))throw Error();
  if(cmd==='install'&&!arg){
    copyFileSync(import.meta.path,installed,1);
    console.log('Установлено в ~/.secretary-connect/desktop.ts. Автозапуск включается отдельно.');
    return;
  }
  if(cmd==='autostart'&&(arg==='on'||arg==='off'))return autostart(arg==='on');
  const file=join(root,'trust.sqlite');
  const db=new Database(file,{create:true});
  try{
    if(!windows)chmodSync(file,0o600);
    db.exec('PRAGMA secure_delete=ON; PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS trust(slot INTEGER PRIMARY KEY CHECK(slot=1),host TEXT,id TEXT,token TEXT,allowed INTEGER,paused INTEGER,epoch INTEGER)');
    const state=db.query('SELECT * FROM trust').get() as State|null;
    if(cmd==='pair'&&arg&&!state)return await pair(db,origin(arg));
    if(cmd==='allow'&&state&&arg&&origin(arg)===state.host){
      db.run('UPDATE trust SET allowed=1 WHERE id=?',[state.id]);
      console.log('Разрешена постоянная проверка временной рабочей области. Отмена: deny.');
      return;
    }
    if(arg)throw Error();
    if(cmd==='status')console.log(JSON.stringify({paired:!!state,allowed:!!state?.allowed,paused:!!state?.paused}));
    else if(cmd==='deny')db.run('UPDATE trust SET allowed=0');
    else if(cmd==='forget')db.run('DELETE FROM trust');
    else if(cmd==='stop')db.run('UPDATE trust SET paused=1,epoch=epoch+1');
    else if(cmd==='run'||cmd==='auto')await run(db,state,cmd==='auto');
    else throw Error();
  }finally{db.close()}
}

if(import.meta.main)try{await main()}catch{
  console.error('Connect: проверьте параметры, адрес Host и состояние сопряжения. '+usage);
  process.exitCode=1;
}
