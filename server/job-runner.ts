import {readFileSync} from 'node:fs';
import sandbox from './job-sandbox.py' with {type:'text'};

const half = 16384;
async function collect(stream: ReadableStream<Uint8Array>, handshake?:{nonce:string; ready:()=>void}) {
  const size = half+40;
  let bytes = 0, head = Buffer.alloc(0), tail = Buffer.alloc(0);
  for await (const chunk of stream) {
    const data = Buffer.from(chunk);
    bytes += data.length;
    if (head.length < size) {
      const prior = head.length;
      head = Buffer.concat([head,data.subarray(0,size-prior)]);
      if (prior < 6 && head.toString().startsWith('ready\n')) handshake?.ready();
    }
    tail = Buffer.concat([tail,data.subarray(-size)]).subarray(-size);
  }
  const header = handshake && head.toString().startsWith('ready\nstart\n') ? 12 : 0;
  const trailer = handshake && tail.subarray(-36,-4).toString()===handshake.nonce ? 36 : 0;
  const code = trailer ? Number(tail.subarray(-4).toString()) : null;
  bytes -= header+trailer;
  const first = head.subarray(header,header+Math.min(half,bytes));
  const end = tail.length-trailer;
  const last = tail.subarray(end-Math.min(half,bytes-first.length),end);
  return {code,bytes,truncated:bytes>2*half,text:Buffer.concat([first,last]).toString(),started:header>0};
}

export function productionParent() {
  if (process.env.SYSTEMD_EXEC_PID !== String(process.pid) || !/\/secretary\.service(?:\/control)?$/.test(readFileSync('/proc/self/cgroup','utf8').trim()))
    throw Error('resource_isolation_unavailable');
  return 'secretary.service';
}

export function runTest(folder:string, file:string, seconds:number, parent:string, signal:AbortSignal) {
  validateTest(file);
  if (!/^([a-zA-Z0-9_-]+)\.service$/.test(parent) || !Number.isInteger(seconds) || seconds<1 || seconds>1800)
    throw Error('invalid_profile');
  const unit = 'secretary-test-'+crypto.randomUUID()+'.service';
  const env = {XDG_RUNTIME_DIR:'/run/user/'+process.getuid!(), PATH:'/usr/bin'};
  const properties = ['BindsTo='+parent,'After='+parent,'KillMode=control-group','TimeoutStopSec=2',
    'RuntimeMaxSec='+seconds,'CPUQuota=100%','MemoryMax=1G','TasksMax=128','NoNewPrivileges=yes',
    'RestrictAddressFamilies=AF_UNIX AF_NETLINK AF_INET','LimitCORE=0','MemorySwapMax=0','OOMPolicy=kill'];
  const proc = Bun.spawn(['/usr/bin/systemd-run','--user','--pipe','--quiet','--collect','--wait',
    '--expand-environment=no','--unit='+unit,...properties.map(p=>'--property='+p),
    '/usr/bin/env','-i','/usr/bin/python3','-I','-B','-S','-c',sandbox,unit,process.execPath,folder,file],
    {env,stdin:'pipe',stdout:'pipe',stderr:'pipe'});
  let registered = false;
  function stop() {
    proc.stdin.end();
    if (registered) Bun.spawn(['/usr/bin/systemctl','--user','stop',unit],{env,stdin:'ignore',stdout:'ignore',stderr:'ignore'});
  }
  signal.addEventListener('abort',stop,{once:true});
  const nonce = crypto.randomUUID().replaceAll('-','');
  const stdout = collect(proc.stdout,{nonce,ready:()=>{
    registered = true;
    if (signal.aborted) return stop();
    proc.stdin.write(nonce);
    proc.stdin.end();
  }});
  const result = Promise.all([proc.exited,stdout,collect(proc.stderr)]).then(([code,out,err])=>{
    signal.removeEventListener('abort',stop);
    const state = signal.aborted ? 'cancelled' : !out.started ? 'rejected' : out.code===null ? 'unknown'
      : code===0 && out.code===0 ? 'succeeded' : 'failed';
    return {unit,code:out.code,state,out,err};
  });
  return {unit,result};
}

export function validateTest(file:unknown): asserts file is string {
  if (typeof file !== 'string' || !/^([a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.test\.[jt]s$/.test(file) || file.length>240)
    throw Error('invalid_profile');
}
