import type { LgIO, LgSocket } from './fast-lg';

export function frame(value:unknown) {
  const json=JSON.stringify(value);
  return json.length+'\n'+json;
}

// The emulator only sees wire messages, never the requested video or configuration.
export function mockLg():LgIO {
  let seq=1, offset=0, position=0, videoId='';
  return {
    connect() {
      const ws:LgSocket={
        onopen:null,onmessage:null,onclose:null,onerror:null,
        close(){},
        send(data) {
          const {id,type,payload,uri}=JSON.parse(String(data));
          const message=type==='register' && payload['client-key'] && !payload.forcePairing && !payload.pairingType
            ? {id,type:'registered',payload:{'client-key':payload['client-key']}}
            : type==='request' && uri==='ssap://com.webos.applicationManager/getForegroundAppInfo'
              ? {id,type:'response',payload:{returnValue:true,appId:'youtube.leanback.v4'}}
              : {id,type:'error'};
          queueMicrotask(()=>ws.onmessage?.call(ws as WebSocket,new MessageEvent('message',{data:JSON.stringify(message)})));
          return 0;
        },
      };
      queueMicrotask(()=>ws.onopen?.call(ws as WebSocket,new Event('open')));
      return ws;
    },
    async request(url,{body,headers,method,signal}) {
      signal?.throwIfAborted();
      const form=body instanceof URLSearchParams ? body : undefined;
      if (url.pathname==='/api/lounge/pairing/get_lounge_token_batch' && form?.get('screen_ids'))
        return Response.json({screens:[{screenId:form.get('screen_ids'),loungeToken:'synthetic'}]});
      const p=url.searchParams;
      if (url.pathname!=='/api/lounge/bc/bind' || new Headers(headers).get('X-YouTube-LoungeId-Token')!=='synthetic')
        throw Error();
      if (form?.get('count')==='0') {
        seq=1; offset=0; videoId='';
        return new Response(frame([[0,['c','fixture']],[1,['S','mock']]]));
      }
      if (p.get('SID')!=='fixture' || p.get('gsessionid')!=='mock' || p.get('AID')!==String(seq)) throw Error();
      if (method==='GET' && p.get('RID')==='rpc' && p.get('CI')==='1' && videoId) {
        const state={videoId,state:'1',currentTime:String(position)};
        position+=0.25;
        return new Response(frame([[++seq,['nowPlaying',state]]]));
      }
      if (form?.get('count')!=='1' || p.get('RID')!==String(offset+2) || form.get('ofs')!==String(offset++)) throw Error();
      if (form.get('req0__sc')==='setPlaylist') {
        videoId=form.get('req0_videoId')!;
        position=Number(form.get('req0_currentTime'));
      } else if (form.get('req0__sc')!=='getNowPlaying') throw Error();
      return new Response(frame([1,seq,0]));
    },
  };
}
