import {expect,test} from 'bun:test';
import {playLG,type LgIO} from './fast-lg';
import {mockLg,frame} from './fast-lg.fixture';

const config={host:'tv.invalid',key:'synthetic',screen:'mock'};
const video={id:'example0001',seconds:42};
function fixture() {
  const controller=new AbortController();
  const base=mockLg();
  const writes:string[]=[];
  let allowed=true,closed=false;
  const io:LgIO={
    connect(url) {
      const ws=base.connect(url);
      ws.close=()=>{closed=true;};
      return ws;
    },
    request(url,init) {
      const body=init.body;
      if (body instanceof URLSearchParams && body.get('req0__sc')==='setPlaylist')
        writes.push(body.get('req0_currentTime')!);
      return base.request(url,init);
    },
  };
  const play=(check?:()=>Promise<number|undefined>)=>playLG(config,video,controller.signal,()=>allowed,io,check);
  return {controller,io,writes,play,closed:()=>closed,revoke(){allowed=false;}};
}

test('повторное чтение после подготовки, одна запись и два подтверждения',async()=>{
  const f=fixture();
  let checks=0;
  const request=f.io.request;
  let bound=false;
  f.io.request=(url,init)=>{
    if (init.body instanceof URLSearchParams && init.body.get('count')==='0') bound=true;
    return request(url,init);
  };
  expect(await f.play(async()=>{checks++;return bound && !f.writes.length ? 43 : undefined;})).toBe(true);
  expect(checks).toBe(1);
  expect(f.writes).toEqual(['43']);
  expect(f.closed()).toBe(true);
});

test('без повторного чтения поддержана позиция ноль',async()=>{
  expect(await playLG(config,{...video,seconds:0},new AbortController().signal,()=>true,mockLg())).toBe(true);
});

for (const reason of ['abort','revoke','changed','error']) test('перед записью — '+reason,async()=>{
  const f=fixture();
  expect(await f.play(async()=>{
    if(reason==='abort') f.controller.abort();
    if(reason==='revoke') f.revoke();
    if(reason==='error') throw Error();
    return reason!=='changed' ? 42 : undefined;
  })).toBe(false);
  expect(f.writes).toHaveLength(0);
  expect(f.closed()).toBe(true);
});

test('отмена прерывает зависшее повторное чтение',async()=>{
  const f=fixture();
  expect(await f.play(()=>{
    queueMicrotask(()=>f.controller.abort());
    return new Promise<number|undefined>(()=>{});
  })).toBe(false);
  expect(f.writes).toHaveLength(0);
});

for(const mode of ['prompt','other key','inactive','switched','late','wrong id']) test('webOS — '+mode,async()=>{
  const f=fixture();
  const connect=f.io.connect;
  let reads=0;
  f.io.connect=url=>{
    const ws=connect(url);
    const send=ws.send.bind(ws);
    ws.send=data=>{
      const msg=JSON.parse(String(data));
      const register=msg.type==='register';
      if (!register) reads++;
      if ((register && ['prompt','other key','wrong id'].includes(mode)) ||
          (!register && reads===({inactive:1,switched:2,late:3} as Record<string,number>)[mode])) {
        const response={id:mode==='wrong id'?'invalid':msg.id,
          type:register && mode!=='prompt'?'registered':'response',
          payload:{returnValue:true,appId:'other','client-key':mode==='other key'?'other':config.key,pairingType:'PROMPT'}};
        ws.onmessage?.call(ws as WebSocket,new MessageEvent('message',{data:JSON.stringify(response)}));
        return 0;
      }
      return send(data);
    };
    return ws;
  };
  expect(await f.play()).toBe(false);
  expect(f.writes.length).toBe(mode==='late'?1:0);
  expect(f.closed()).toBe(true);
});

for (const mode of ['stale','frozen','paused','wrong video','wrong time','disconnect','broken','abort','contradiction']) {
  test('Lounge не подтверждает — '+mode,async()=>{
    const f=fixture();
    const request=f.io.request;
    let polls=0;
    f.io.request=async(url,init)=>{
      const result=await request(url,init);
      if(init.method!=='GET') return result;
      if(++polls>2 || mode==='broken') return new Response('1\n[');
      if(mode==='abort') f.controller.abort();
      const seq=mode==='stale'?1:polls+1;
      const state={videoId:mode==='wrong video'?'other':video.id,state:mode==='paused'?2:1,
        currentTime:mode==='frozen'?42:mode==='wrong time'?100:42+polls/4};
      return new Response(frame([[seq,['nowPlaying',state]]])+
        (mode==='contradiction' && polls===2 ?frame([[seq+1,['onStateChange',{state:1,currentTime:900}]]]):'')+
        (mode==='disconnect' && polls===2 ?frame([[seq+1,['loungeScreenDisconnected']]]):''));
    };
    expect(await f.play()).toBe(false);
    expect(f.writes).toHaveLength(1);
  });
}

test('невалидный вход и отсутствие разрешения не открывают соединение',async()=>{
  const f=fixture();
  let opens=0;
  f.io.connect=()=>{opens++;throw Error();};
  for(const input of [{...config,key:''},{...config,screen:''},{...config,host:'bad/path'}])
    expect(await playLG(input,video,f.controller.signal,()=>true,f.io)).toBe(false);
  for(const seconds of [-1,NaN,Infinity])
    expect(await playLG(config,{...video,seconds},f.controller.signal,()=>true,f.io)).toBe(false);
  f.revoke();
  expect(await f.play()).toBe(false);
  expect(opens).toBe(0);
});

test('отмена во время ожидания регистрации закрывает WS',async()=>{
  const f=fixture();
  const connect=f.io.connect;
  f.io.connect=url=>{
    const ws=connect(url);
    ws.send=()=>{f.controller.abort();return 0;};
    return ws;
  };
  expect(await f.play()).toBe(false);
  expect(f.closed()).toBe(true);
  expect(f.writes).toHaveLength(0);
});

test('токен другого экрана не даёт перейти к записи',async()=>{
  const f=fixture();
  f.io.request=async()=>Response.json({screens:[{screenId:'other',loungeToken:'synthetic'}]});
  expect(await f.play()).toBe(false);
  expect(f.writes).toHaveLength(0);
});

test('накопленные до подтверждения записи события не доказывают запуск',async()=>{
  const f=fixture();
  const request=f.io.request;
  let polls=0;
  f.io.request=async(url,init)=>{
    const response=await request(url,init);
    if(init.body instanceof URLSearchParams && init.body.get('req0__sc')==='setPlaylist')
      return new Response(frame([1,3,0]));
    if(init.method==='GET' && ++polls>2) throw Error();
    return response;
  };
  expect(await f.play()).toBe(false);
  expect(f.writes).toHaveLength(1);
});

test('после потери подтверждения нет повторной записи',async()=>{
  const f=fixture();
  const request=f.io.request;
  f.io.request=async(url,init)=>{
    const response=await request(url,init);
    if(f.writes.length) throw Error();
    return response;
  };
  expect(await f.play()).toBe(false);
  expect(f.writes).toHaveLength(1);
});

test('Повреждённая квитанция не подтверждает отправку',async()=>{
  const f=fixture();
  const request=f.io.request;
  f.io.request=async(url,init)=>{
    const result=await request(url,init);
    if(init.body instanceof URLSearchParams && init.body.get('req0__sc')==='setPlaylist')
      return new Response(frame([null,0,{}]));
    return result;
  };
  expect(await f.play()).toBe(false);
  expect(f.writes).toHaveLength(1);
});
