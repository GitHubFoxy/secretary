import {trustedProgram} from './trusted-program';
type Send = (frame:object)=>void;
type Sample = {id:string; seconds:number};
export type NodeVideo = Sample & {connection:AbortSignal};

const readMs = 2500;

function sample(value:unknown):Sample|undefined {
  if (!value || typeof value!=='object') return;
  const {id,seconds} = value as Partial<Sample>;
  if (typeof id==='string' && /^[a-zA-Z0-9_-]{11}$/.test(id) &&
      typeof seconds==='number' && Number.isSafeInteger(seconds) && seconds>=0 && seconds<86400)
    return {id,seconds};
}

// One outstanding request per authorized socket. No sample or Node clock is cached.
export function videoLink(send:Send) {
  const connection = new AbortController();
  let pending:{id:string; finish:(value?:unknown)=>void}|undefined;
  return {
    async read(signal:AbortSignal):Promise<NodeVideo|undefined> {
      if (pending || signal.aborted || connection.signal.aborted) return;
      const start = performance.now();
      const wall = Date.now();
      const id = crypto.randomUUID();
      return new Promise(resolve=>{
        function finish(value?:unknown) {
          if (pending?.id!==id) return;
          pending = undefined;
          clearTimeout(timer);
          signal.removeEventListener('abort',cancel);
          // A delayed event loop can dispatch a reply before its overdue timeout.
          const age = Date.now()-wall;
          const result = !signal.aborted && !connection.signal.aborted && age>=0 && age<readMs &&
            performance.now()-start<readMs && sample(value);
          resolve(result ? {...result,connection:connection.signal} : undefined);
        }
        function cancel() {
          if (pending?.id!==id) return;
          finish();
          send({type:'cancelVideoRead',requestId:id});
        }
        const timer = setTimeout(cancel,readMs);
        pending = {id,finish};
        signal.addEventListener('abort',cancel,{once:true});
        send({type:'readVideo',requestId:id});
      });
    },
    receive(id:string,value:unknown) {
      if (pending && pending.id===id) pending.finish(value);
    },
    close() {
      connection.abort();
      pending?.finish();
    },
  };
}

async function readAX(path:string,signal:AbortSignal) {
  // The executable comes solely from the local operator. Never pass Host
  // arguments, credentials, or raw diagnostics across this boundary.
  if (!trustedProgram(path)) return;
  const child = Bun.spawn([path],{env:{PATH:'/usr/bin:/bin'},stdin:'ignore',stdout:'pipe',stderr:'ignore'});
  const stop = ()=>child.kill('SIGKILL');
  signal.addEventListener('abort',stop,{once:true});
  try {
    let output = Buffer.alloc(0);
    for await (const bytes of child.stdout) {
      if (signal.aborted || output.length+bytes.length>256) return;
      output = Buffer.concat([output,bytes]);
    }
    if (await child.exited===0 && !signal.aborted) return sample(JSON.parse(output.toString('utf8')));
  } finally {
    signal.removeEventListener('abort',stop);
    if (child.exitCode===null && !child.killed) stop();
  }
}

export function macReader(send:Send,platform=process.platform) {
  const path = process.env.SECRETARY_FAST_AX;
  if (platform!=='darwin' || process.env.SECRETARY_FAST_VIRTUAL==='1' || !path?.startsWith('/')) return;
  let active:{id:string; controller:AbortController}|undefined;
  return {
    cancel(id?:string) {
      if (active && (id===undefined || active.id===id)) active.controller.abort();
    },
    async read(id:string) {
      if (typeof id!=='string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) return;
      if (active) {
        if (active.id!==id) send({type:'videoSample',requestId:id});
        return;
      }
      const controller = new AbortController();
      active = {id,controller};
      const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(readMs)]);
      let result:Sample|undefined;
      try { result = await readAX(path,signal); }
      catch { /* Missing permission, failed helper or malformed output. */ }
      active = undefined;
      if (!controller.signal.aborted)
        send({type:'videoSample',requestId:id,sample:signal.aborted ? undefined : result});
    },
  };
}
