import {expect,test} from 'bun:test';
import {BackgroundVM,supportedVM} from './vm';
import {vmCall} from './vm-tool';

test('Одна VM на всех, остановка после последнего хода и пробуждение', async()=>{
  const events:string[]=[];
  const vm=new BackgroundVM({
    async start(){events.push('start')},async stop(){events.push('stop')},
    async exec(script){events.push('exec');return 'secretary-ready'}
  },25);
  const done=Promise.withResolvers<void>();
  const first=vm.use(async()=>await done.promise);
  await vm.use(async exec=>{await exec('ps',new AbortController().signal)});
  await Bun.sleep(50);
  expect(events).toEqual(['start','exec','exec']);
  done.resolve(); await first;
  await Bun.sleep(60);
  expect(vm.snapshot().state).toBe('stopped');
  await vm.use(async()=>{});
  await vm.stop();
  expect(events).toEqual(['start','exec','exec','stop','start','exec','stop']);
});

test('Ошибка первого запуска не запускает действие на родителе, разрешён повтор',async()=>{
  let failed=true;
  const vm=new BackgroundVM({async start(){if(failed)throw Error('offline')},async stop(){},async exec(){return 'secretary-ready'}});
  let calls=0;
  await expect(vm.use(async()=>calls++)).rejects.toThrow('offline');
  expect(vm.snapshot().state).toBe('error');
  failed=false;
  await vm.use(async()=>calls++);
  expect(calls).toBe(1);
  await vm.stop();
});

test('vm_exec отклоняет неизвестные инструменты и отменённые вызовы',async()=>{
  let called=false;
  const exec=async()=>{called=true;return 'unexpected'};
  expect((await vmCall({},exec,new AbortController().signal)).success).toBe(false);
  expect((await vmCall({tool:'vm_exec',arguments:{script:'pwd'}},exec,AbortSignal.abort())).success).toBe(false);
  expect(called).toBe(false);
  expect(supportedVM('darwin','x64')).toBe(false);
  expect(supportedVM('darwin','arm64')).toBe(true);
  expect(supportedVM('win32','x64')).toBe(true);
  expect(supportedVM('linux','x64')).toBe(true);
});

test('Node передаёт vm_exec только фоновому треду и никогда не подменяет VM локальной командой',async()=>{
  const {nodeTurns}=await import('./node-turns');
  const scripts:string[]=[];
  const vm=new BackgroundVM({
    async start(){},async stop(){},async exec(script) {
      if(script.includes('secretary-ready')) return 'secretary-ready';
      scripts.push(script);
      return 'Linux';
    }
  });
  const results=Promise.withResolvers<any>();
  let enabled=true;
  const turns=nodeTurns({codex:async o=>{
    if(!o.vmExec)throw Error('missing tool');
    const result=await vmCall({tool:'vm_exec',arguments:{script:'uname'}},o.vmExec,o.stop);
    o.onAccepted();
    return result.success && result.contentItems[0].text==='Linux';
  }},()=>true,(msg:any)=>{if(msg.type==='finish')results.resolve(msg)},()=>enabled?vm:undefined);
  const frame={type:'start' as const,vm:true,mcp:false,turnId:'one',sessionId:1,harness:'codex' as const,
    text:'system',options:{folder:'/workspace',model:'test',resumeId:null,reasoning:null}};
  turns.receive(frame);
  expect(await results.promise).toMatchObject({ok:true});
  enabled=false;
  turns.receive({...frame,turnId:'two'});
  await turns.shutdown();
  await vm.stop();
  expect(scripts).toEqual(['cd /workspace || exit 1\nuname']);
});
