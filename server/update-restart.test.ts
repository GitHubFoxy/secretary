import { runningRevision } from './update-receipt';
import { symlinkSync } from 'node:fs';
import { test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from './database';
import { prepareWatch } from './assignment-watch';
import { finishStep } from './commitments';

test('Host после штатного завершения и потери сигнала verified сохраняет ровно одно продолжение',async()=>{
  const home=mkdtempSync(join(tmpdir(),'verified-'));
  const root=join(home,'.secretary');
  mkdirSync(root);
  const db=openDatabase(join(root,'secretary.sqlite'));
  const ticket=crypto.randomUUID();
  // No real harness, credentials or inherited configuration. Observe the actual queue commit.
  const env={HOME:home,PATH:home,SECRETARY_PORT:'0',SECRETARY_MCP_PORT:'0',SECRETARY_PREVIEW_PORT:'0'};
  async function boot(expected:number) {
    const host=Bun.spawn([process.execPath,join(import.meta.dir,'index.ts')],{cwd:home,env,stdout:'pipe',stderr:'inherit'});
    try {
      const {value}=await host.stdout.getReader().read();
      const url=new URL(new TextDecoder().decode(value).match(/http:\/\/[^\s]+/)![0]);
      const health=await fetch(new URL('/health',url));
      expect(await health.json()).toMatchObject({ok:true,app:'secretary'});
      const rows=db.query("SELECT parent FROM request_steps WHERE kind='resume'").values();
      console.log('Isolated Host',host.pid,'health',health.status,'resume',rows.length);
      expect(rows).toEqual(expected ? [[101]] : []);
    } finally { host.kill(); await host.exited; }
  }
  try {
    const revision=runningRevision();
    symlinkSync(Bun.which('git')!,join(home,'git'));
    prepareWatch(db);
    for(const id of [1,2]) db.run("INSERT INTO sessions(id,folder,harness,model,status) VALUES(?,?,'codex','model','idle')",[id,id===1?root:home]);
    db.run("INSERT INTO request_steps(id,session,kind,state,created) VALUES(100,1,'request','silent',0)");
    db.run("INSERT INTO request_steps(id,session,kind,created,parent) VALUES(101,2,'send',0,100)");
    db.run("UPDATE request_steps SET state='accepted',turn_id=id WHERE id=101");
    db.run("UPDATE assignment_watch SET phase='waiting'");
    db.run('INSERT INTO update_wait(step,ticket,revision) VALUES(101,?,?)',[ticket,revision]);
    finishStep(db,101,'silent',undefined,'NO_REPLY');
    await boot(0);
    await boot(0);
    // Installer commits while Host is offline. No live notification can arrive.
    const wrong=Bun.spawnSync([process.execPath,join(import.meta.dir,'update-receipt.ts'),ticket,'b'.repeat(40)],{cwd:home,env});
    expect(wrong.exitCode).not.toBe(0);
    const receipt=Bun.spawnSync([process.execPath,join(import.meta.dir,'update-receipt.ts'),ticket,revision],{cwd:home,env});
    expect(receipt.exitCode).toBe(0);
    await boot(1);
    await boot(1);
  } finally { db.close(); rmSync(home,{recursive:true,force:true}); }
},30000);
