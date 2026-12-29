import { setTimeout as delay } from 'node:timers/promises';

type Config = { host:string; key:string; screen:string };
type Video = { id:string; seconds:number };
export type LgSocket = Pick<WebSocket,'send'|'close'|'onopen'|'onmessage'|'onerror'|'onclose'>;
export type LgIO = {
  connect(url:string):LgSocket;
  request(url:URL, init:RequestInit):Promise<Response>;
};

const live:LgIO = {
  connect:url=>new WebSocket(url),
  request:(url,init)=>fetch(url,init),
};

function requireTrue(ok:unknown): asserts ok {
  if (!ok) throw Error('LG не подтвердил операцию');
}

// BrowserChannel counts UTF-16 code units, not bytes.
function* frames(body:string) {
  while (body.length) {
    const header=/^([1-9]\d*)\n/.exec(body);
    requireTrue(header);
    const length=Number(header[1]);
    body=body.slice(header[0].length);
    requireTrue(length<=body.length);
    const frame=JSON.parse(body.slice(0,length));
    requireTrue(Array.isArray(frame));
    yield frame;
    body=body.slice(length);
  }
}

function webOS(ws:LgSocket, signal:AbortSignal, stop:AbortController, check:()=>void) {
  let seq=0;
  let receive:((message:MessageEvent)=>void)|undefined;
  const fail=()=>stop.abort();
  ws.onerror=ws.onclose=fail;
  ws.onmessage=event=>receive?.(event);
  const opened=new Promise<void>((resolve,reject)=>{
    signal.throwIfAborted();
    ws.onopen=()=>resolve();
    signal.addEventListener('abort',()=>reject(Error()),{once:true});
  });
  async function exchange(request:object,expected:string) {
    const id=String(++seq);
    const response=await new Promise<string>((resolve,reject)=>{
      const abort=()=>reject(Error());
      signal.addEventListener('abort',abort,{once:true});
      receive=event=>{
        signal.removeEventListener('abort',abort);
        receive=undefined;
        resolve(event.data);
      };
      check();
      ws.send(JSON.stringify({id,...request}));
    });
    const message=JSON.parse(response);
    requireTrue(message.id===id && message.type===expected && message.payload);
    return message.payload;
  }
  return {
    async register(key:string) {
      await opened;
      const result=await exchange({type:'register',payload:{
        'client-key':key,forcePairing:false,
        manifest:{manifestVersion:1,appVersion:'1.0',permissions:['READ_RUNNING_APPS']},
      }},'registered');
      requireTrue(result['client-key']===key);
    },
    async youtube() {
      const result=await exchange({type:'request',
        uri:'ssap://com.webos.applicationManager/getForegroundAppInfo'},'response');
      requireTrue(result.returnValue===true && result.appId==='youtube.leanback.v4');
    },
  };
}

export async function playLG(config:Config, video:Video, signal:AbortSignal,
  authorized:()=>boolean, io:LgIO=live, recheck?:()=>Promise<number|undefined>):Promise<boolean> {
  const started=performance.now();
  const wall=Date.now();
  const stop=new AbortController();
  const lifetime=AbortSignal.any([signal,stop.signal,AbortSignal.timeout(12000)]);
  const check=()=>{
    requireTrue(Date.now()>=wall && Date.now()-wall<12000);
    requireTrue(!lifetime.aborted && authorized()===true && !lifetime.aborted);
  };
  let ws:LgSocket|undefined;
  try {
    const {host,key,screen}=config;
    const {id}=video;
    let {seconds}=video;
    requireTrue(typeof host==='string' && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(host) &&
      typeof key==='string' && key.trim() && typeof screen==='string' && screen.trim());
    requireTrue(typeof id==='string' && /^[\w-]{11}$/.test(id) &&
      Number.isFinite(seconds) && seconds>=0 && seconds<86400);
    check();
    ws=io.connect('ws://'+host+':3000');
    const tv=webOS(ws,lifetime,stop,check);
    await tv.register(key);
    await tv.youtube();

    async function request(path:string, data?:Record<string,string>, token?:string) {
      const url=new URL(path,'https://www.youtube.com/api/lounge/');
      const init:RequestInit={signal:lifetime,redirect:'error',cache:'no-store',credentials:'omit',
        method:data?'POST':'GET',body:data && new URLSearchParams(data),
        headers:token ? {'X-YouTube-LoungeId-Token':token} : undefined};
      check();
      const response=await io.request(url,init);
      requireTrue(response.ok);
      return response.text();
    }
    const {screens}=JSON.parse(await request('pairing/get_lounge_token_batch',{screen_ids:screen}));
    const token=screens.find((s:{screenId:string})=>s.screenId===screen)?.loungeToken;
    requireTrue(typeof token==='string' && token.length);
    const params=new URLSearchParams({device:'REMOTE_CONTROL',id:crypto.randomUUID(),name:'Secretary',
      VER:'8',v:'2',CVER:'1',RID:'1'});
    const bind=(data?:Record<string,string>)=>request('bc/bind?'+params,data,token);
    let aid=-1;
    function* events(body:string) {
      for (const batch of frames(body)) for (const [seq,event] of batch) {
        requireTrue(Number.isSafeInteger(seq) && Array.isArray(event));
        if (seq<=aid) continue;
        aid=seq;
        params.set('AID',String(seq));
        requireTrue(!['stop','close','loungeScreenDisconnected'].includes(event[0]));
        yield event;
      }
    }
    for (const [type,value] of events(await bind({count:'0'}))) {
      if (typeof value==='string' && value) {
        if (type==='c') params.set('SID',value);
        if (type==='S') params.set('gsessionid',value);
      }
    }
    requireTrue(params.has('SID'));
    let offset=0;
    async function command(data:Record<string,string>) {
      params.set('RID',String(offset+2));
      const ack=[...frames(await bind({count:'1',ofs:String(offset++),...data}))];
      requireTrue(ack.length===1 && ack[0].length===3 &&
        (ack[0][0]===0 || ack[0][0]===1) && Number.isSafeInteger(ack[0][1]) && ack[0][1]>=0 &&
        Number.isSafeInteger(ack[0][2]) && ack[0][2]>=0);
      return ack[0][1] as number;
    }

    const foreground=performance.now();
    await tv.youtube();
    check();
    const sampled=recheck ? performance.now() : started;
    const sampledWall=recheck ? Date.now() : wall;
    if (recheck) {
      const cancelled=new Promise<undefined>(resolve=>lifetime.addEventListener('abort',()=>resolve(undefined),{once:true}));
      const fresh=await Promise.race([recheck(),cancelled]);
      if (fresh===undefined || !Number.isSafeInteger(fresh) || fresh<seconds || fresh>=86400) return false;
      seconds=fresh;
    }
    const sent=performance.now();
    requireTrue(Date.now()>=sampledWall && Date.now()-sampledWall<=3000);
    requireTrue(sent-sampled<=3000 && sent-foreground<=3000);
    // The forward-channel ACK carries the latest server sequence at send time.
    const before=await command({req0__sc:'setPlaylist',req0_videoId:id,req0_currentTime:String(seconds)});
    let previous:number|undefined;
    for (let attempt=0;attempt<12;attempt++) {
      if (attempt>1) await delay(200,undefined,{signal:lifetime});
      await command({req0__sc:'getNowPlaying'});
      params.set('RID','rpc');
      params.set('TYPE','xmlhttp');
      params.set('CI','1');
      const polled=performance.now();
      const body=await bind();
      params.delete('TYPE');
      params.delete('CI');
      let position:number|undefined;
      for (const [type,state] of events(body)) {
        if (aid<=before) continue;
        if (type!=='nowPlaying' && type!=='onStateChange') continue;
        const time=state.currentTime;
        const transition=type==='onStateChange';
        if ((state.videoId===id || (transition && state.videoId===undefined)) && (state.state==='1' || state.state===1) &&
          (typeof time==='number' || (typeof time==='string' && /^\d+(\.\d+)?$/.test(time))) &&
          time>=0 && time>=seconds-2 && time<=seconds+(performance.now()-sent)/1000+2) {
          if (!transition) position=Number(time);
          else if (Number(time)<(position??previous??0)) position=previous=undefined;
        } else position=previous=undefined;
      }
      if (position===undefined) continue;
      if (previous!==undefined && position>previous) {
        await tv.youtube();
        check();
        return performance.now()-polled<=3000;
      }
      previous=position;
    }
  } catch {
    // Transport errors may contain private URLs, headers or screen data.
  } finally {
    stop.abort();
    try { ws?.close(); } catch { /* No retry on disconnect. */ }
  }
  return false;
}
