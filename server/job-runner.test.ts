import {Sessions} from './sessions';
import {dispatcherFor} from './mcp-dispatcher';
import {openDatabase} from './database';
import * as runner from './job-runner';
import type {Turn} from './harness';
import {test,expect,spyOn} from 'bun:test';
import {mkdirSync,copyFileSync,existsSync,mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runTest} from './job-runner';

function command(...cmd:string[]) {
  const r=Bun.spawnSync(cmd,{stdout:'pipe',stderr:'pipe'});
  if(r.exitCode) throw Error(r.stderr.toString());
  return r.stdout.toString();
}
test.skipIf(process.env.JOB_ISOLATION_TEST!=='1')('реальный transient unit, Git HEAD и границы bwrap',async()=>{
  const folder=mkdtempSync(join(tmpdir(),'job-'));
  const linked=join(folder,'linked');
  const forged=join(folder,'forged');
  const parent='synthetic-'+crypto.randomUUID()+'.service';
  const git=(...args:string[])=>command('/usr/bin/git','-C',folder,...args);
  let stopped=false;
  const stop=()=>command('/usr/bin/systemctl','--user','stop',parent);
  command('/usr/bin/systemd-run','--user','--collect','--unit='+parent,'/usr/bin/sleep','90');
  try {
    git('init','-q');
    mkdirSync(join(folder,'server'));
    writeFileSync(join(folder,'server/job-sandbox.py'),'embedded resource');
    writeFileSync(join(folder,'ok.test.ts'),`
      import {test,expect} from 'bun:test';
      import {existsSync} from 'node:fs';
      test('inside',async()=>{
        for (const path of ['/run','/home','/project/.git','/project/.env','/project/local.ts','/sys','/etc/passwd','/bin/sh'])
          expect(existsSync(path)).toBe(false);
        expect(await Bun.file('/project/server/job-sandbox.py').text()).toBe('embedded resource');
        expect(process.env.SECRET).toBeUndefined();
        expect(await Bun.file('/proc/net/dev').text()).not.toContain('eth0');
        const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('loopback')});
        try {expect(await (await fetch(server.url)).text()).toBe('loopback')} finally {server.stop(true)}
        await expect(Bun.connect({hostname:'192.0.2.1',port:443,socket:{data(){}}})).rejects.toThrow();
        console.log('BEGIN'+'x'.repeat(80000)+'END');
      });`);
    writeFileSync(join(folder,'slow.test.ts'),"import {test} from 'bun:test';test('slow',()=>Bun.sleep(60000),70000)");
    writeFileSync(join(folder,'fail.test.ts'),"import {test} from 'bun:test';test('expected failure',()=>{throw Error('fixture')})");
    writeFileSync(join(folder,'.env'),'SECRET=hidden');
    git('add','.');
    git('-c','user.email=test@example.invalid','-c','user.name=test','commit','-qm','fixture');
    writeFileSync(join(folder,'ok.test.ts'),'throw Error("dirty")');
    writeFileSync(join(folder,'local.ts'),'throw Error("untracked")');
    const controller=new AbortController();
    const missing=await runTest(folder,'missing.test.ts',10,parent,controller.signal).result;
    expect(missing.state).toBe('rejected');
    expect(missing.out.started).toBe(false);
    const r=await runTest(folder,'ok.test.ts',15,parent,controller.signal).result;
    expect(r.code).toBe(0);
    expect(r.state).toBe('succeeded');
    expect(r.out.truncated).toBe(true);
    expect(r.out.text.length).toBe(32768);
    expect(r.out.text).toContain('BEGIN');
    expect(r.out.text).toContain('END');
    const failure=await runTest(folder,'fail.test.ts',10,parent,controller.signal).result;
    expect(failure.state).toBe('failed');
    expect(failure.code).toBe(1);
    expect(failure.err.text).toContain('fixture');
    git('worktree','add','-qb','profile',linked);
    writeFileSync(join(linked,'linked.test.ts'),"import {test} from 'bun:test';test('linked',()=>{})");
    git('-C',linked,'add','linked.test.ts');
    git('-C',linked,'-c','user.email=test@example.invalid','-c','user.name=test','commit','-qm','linked');
    writeFileSync(join(linked,'linked.test.ts'),'throw Error("dirty linked")');
    const linkedResult=await runTest(linked,'linked.test.ts',10,parent,controller.signal).result;
    expect(linkedResult.state).toBe('succeeded');
    mkdirSync(forged);
    copyFileSync(join(linked,'.git'),join(forged,'.git'));
    expect((await runTest(forged,'linked.test.ts',10,parent,controller.signal).result).state).toBe('rejected');
    writeFileSync(join(folder,'.git/worktrees/linked/commondir'),'/tmp');
    expect((await runTest(linked,'linked.test.ts',10,parent,controller.signal).result).state).toBe('rejected');
    await integration(parent,folder);
    const slow=()=>runTest(folder,'slow.test.ts',20,parent,controller.signal);
    const cancelled=slow();
    await Bun.sleep(400);
    const props=command('/usr/bin/systemctl','--user','show',cancelled.unit,
      '-p','ControlGroup,BindsTo,After,KillMode,RuntimeMaxUSec,MemoryMax,CPUQuotaPerSecUSec,TasksMax');
    expect(props).toContain('BindsTo='+parent);
    expect(props.split('\n').find(line=>line.startsWith('After='))).toContain(parent);
    for(const field of ['KillMode=control-group','RuntimeMaxUSec=20s','MemoryMax=1073741824','CPUQuotaPerSecUSec=1s','TasksMax=128'])
      expect(props).toContain(field);
    const group='/sys/fs/cgroup'+props.match(/ControlGroup=(.*)/)![1];
    const limits=await Promise.all(['cpu.max','memory.max','pids.max'].map(async name=>(await Bun.file(group+'/'+name).text()).trim()));
    expect(limits).toEqual(['100000 100000','1073741824','128']);
    controller.abort();
    expect((await cancelled.result).state).toBe('cancelled');
    expect(existsSync(group+'/cgroup.procs')).toBe(false);
    const timeout=await runTest(folder,'slow.test.ts',1,parent,new AbortController().signal).result;
    expect(timeout.out.started).toBe(true);
    expect(timeout.state).toBe('unknown');
    const bound=runTest(folder,'slow.test.ts',20,parent,new AbortController().signal);
    await Bun.sleep(400);
    stop();
    stopped=true;
    const killed=await bound.result;
    expect(killed.out.started).toBe(true);
    expect(killed.state).toBe('unknown');
  } finally {if(!stopped) stop();rmSync(folder,{recursive:true,force:true});}
},30000);

async function integration(parent:string,folder:string) {
  const mock=spyOn(runner,'productionParent').mockReturnValue(parent);
  const event=Promise.withResolvers<string>();
  const db=openDatabase(':memory:');
  let first=true;
  const codex:Turn=async(options,text)=>{
    options.onUnrestrictedCodex?.();
    options.onDispatching();
    options.onAccepted();
    if (!first) {
      event.resolve(text);
      return new Promise(resolve=>options.stop.addEventListener('abort',()=>resolve(false)));
    }
    first=false;
    await start();
    options.onEvent({type:'result',result:'NO_REPLY'});
    return true;
  };
  const sessions=new Sessions(db,{turns:{codex},checkModel:async()=>{},onEvent(){},onChange(){}});
  sessions.load(folder);
  const api=dispatcherFor(sessions,1,{}, {reauthorize(){}});
  const args={id:crypto.randomUUID(),seconds:10,test:'ok.test.ts'};
  async function start() {
    try {
      const job=await api.execute('job_start',args);
      expect(job.state).toBe('waiting');
      expect(await api.execute('job_start',args)).toEqual(job);
    } catch (error) { event.reject(error); }
  }
  try {
    sessions.get(1).send('test');
    expect(await event.promise).toContain(args.id);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(db.query('SELECT count(*) AS n FROM job_tests').get()).toEqual({n:1});
    const result=await api.execute('job_read',{id:args.id});
    expect(result.state).toBe('succeeded');
    expect(result.code).toBe(0);
    expect(result.output.stdout.truncated).toBe(true);
    db.run('UPDATE job_tests SET expires=1');
    expect((await api.execute('job_read',{id:args.id})).output).toBeUndefined();
    const slow={...args,id:crypto.randomUUID(),test:'slow.test.ts'};
    await api.execute('job_start',slow);
    await Bun.sleep(400);
    sessions.stop(1);
    await Bun.sleep(200);
    expect(db.query('SELECT state FROM async_jobs WHERE id=?').get(slow.id)).toEqual({state:'cancelled'});
    expect(sessions.get(1).queue.length).toBe(0);
  } finally {mock.mockRestore();}
}

test('профиль отклоняет произвольные пути и аргументы до регистрации',()=>{
  for (const path of ['../test.test.ts','/etc/test.test.ts','one.test.ts --watch','test.ts','a/b.test.ts;id'])
    expect(()=>runner.validateTest(path)).toThrow('invalid_profile');
});

test('без подтверждения политики текущего хода Codex регистрация запрещена',async()=>{
  const db=openDatabase(':memory:');
  const codex:Turn=options=>new Promise(resolve=>{
    options.onDispatching();
    options.onAccepted();
    options.stop.addEventListener('abort',()=>resolve(false));
  });
  const sessions=new Sessions(db,{turns:{codex},checkModel:async()=>{},onEvent(){},onChange(){}});
  sessions.load(tmpdir());
  sessions.get(1).send('test');
  const api=dispatcherFor(sessions,1,{}, {reauthorize(){}});
  await expect(api.execute('job_start',{id:crypto.randomUUID(),seconds:10,test:'ok.test.ts'})).rejects.toThrow('policy_unverified');
  expect(db.query('SELECT count(*) AS n FROM async_jobs').get()).toEqual({n:0});
  sessions.stop(1);
});
