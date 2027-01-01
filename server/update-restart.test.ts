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
  async function boot(expected:number,server=import.meta.dir) {
    const host=Bun.spawn([process.execPath,join(server,'index.ts')],{cwd:home,env,stdout:'pipe',stderr:'inherit'});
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
    db.run('INSERT INTO release_wait(step,ticket,revision) VALUES(101,?,?)',[ticket,revision]);
    finishStep(db,101,'silent',undefined,'NO_REPLY');
    await boot(0);
    await boot(0);
    // Installer commits while Host is offline. No live notification can arrive.
    const wrong=Bun.spawnSync([process.execPath,join(import.meta.dir,'update-receipt.ts'),ticket,'b'.repeat(40)],{cwd:home,env});
    expect(wrong.exitCode).not.toBe(0);
    // Lose the installer ACK immediately after SQLite commits, before even closing the writer.
    const writer=join(home,'writer.ts');
    writeFileSync(writer,`import {Database} from 'bun:sqlite';
      import {verifyUpdate} from ${JSON.stringify(join(import.meta.dir,'update-receipt.ts'))};
      const db=new Database(process.env.HOME+'/.secretary/secretary.sqlite');
      verifyUpdate(db,process.argv[2],process.argv[3]);
      process.exit(23);`);
    const loseAck=()=>{
      const receipt=Bun.spawnSync([process.execPath,writer,ticket,revision],{cwd:home,env});
      expect(receipt.exitCode).toBe(23);
      expect(db.query('SELECT verified FROM release_wait WHERE ticket=?').values(ticket)).toEqual([[1]]);
      console.log('SQLite commit survived loss of installer ACK');
    };
    loseAck();
    const legacy=join(import.meta.dir,'../legacy-101ac6c8/server');
    if (existsSync(legacy)) {
      db.run('CREATE TABLE recent_data(value TEXT)');
      db.run("INSERT INTO recent_data VALUES('after-install')");
      await boot(0,legacy);
      expect(db.query('SELECT count(*) FROM update_wait').values()).toEqual([[0]]);
      await boot(0);
      expect(db.query('SELECT verified FROM release_wait').values()).toEqual([[0]]);
      expect(db.query('SELECT * FROM recent_data').values()).toEqual([['after-install']]);
      console.log('101ac6c8 rollback: no resume, recent data preserved, fresh verification required');
      loseAck();
    }
    await boot(1);
    if (existsSync(legacy)) {
      const queued=()=>db.query(`SELECT q.id FROM pending_messages q JOIN request_steps r ON r.id=q.id
        WHERE r.kind='resume' AND r.state='queued' AND q.in_flight=0`).values();
      const original=queued();
      expect(original).toHaveLength(1);
      await boot(1,legacy);
      expect(queued()).toEqual(original);
      await boot(1);
      expect(queued()).toEqual(original);
      expect(db.query('SELECT verified FROM release_wait').values()).toEqual([[0]]);
      const fresh=Bun.spawnSync([process.execPath,join(import.meta.dir,'update-receipt.ts'),ticket,revision],{cwd:home,env});
      expect(fresh.exitCode).toBe(0);
      console.log('101ac6c8 rollback after enqueue: same pending ID, fresh receipt required');
    }
    await boot(1);
  } finally { db.close(); rmSync(home,{recursive:true,force:true}); }
},30000);

import {existsSync,chmodSync,readFileSync,readlinkSync,writeFileSync} from 'node:fs';

test('Установщик отклоняет другой архив до остановки и откатывает переключение при отказе квитанции',()=>{
  const home=mkdtempSync(join(tmpdir(),'install-'));
  const root=join(home,'.secretary');
  mkdirSync(root);
  const path=join(root,'secretary.sqlite');
  const db=openDatabase(path);
  try {
    prepareWatch(db);
    const ticket=crypto.randomUUID();
    const hash=new Bun.CryptoHasher('sha256').update('archive').digest('hex');
    db.run('INSERT INTO release_wait(step,ticket,revision) VALUES(101,?,?)',[ticket,'b'.repeat(64)]);
    symlinkSync('previous',join(root,'current'));
    function stub(name:string,script:string) {
      const file=join(home,name);
      writeFileSync(file,'#!/bin/sh\nset -eu\n'+script);
      chmodSync(file,0o700);
    }
    stub('systemctl','echo "$2" >> "$HOME/actions"');
    stub('curl',`case "$*" in
      *sha256*) printf %s "${hash}" > "$5";;
      *tar.gz*) printf archive > "$5";;
    esac`);
    stub('tar',`/bin/mkdir -p "$4/server" "$4/web/dist"
      for f in server/index.ts server/update.ts web/dist/index.html secretary; do : > "$4/$f"; done`);
    writeFileSync(join(home,'health.ts'),`import {Database} from 'bun:sqlite';
      globalThis.fetch=async()=>{
        const db=new Database(process.env.HOME+'/.secretary/secretary.sqlite');
        db.run("CREATE TABLE recent_data AS SELECT 'after-install' AS value");
        db.close();
        return Response.json({app:'secretary',ok:true});
      };`);
    const install=()=>Bun.spawnSync([process.execPath,'--preload',join(home,'health.ts'),join(import.meta.dir,'update.ts'),ticket],
      {cwd:home,env:{HOME:home,PATH:home}});
    const mismatch=install();
    expect(mismatch.exitCode).toBe(1);
    expect(mismatch.stderr.toString()).toContain('не соответствует ожиданию');
    expect(existsSync(join(home,'actions'))).toBe(false);
    db.run('UPDATE release_wait SET revision=?',[hash]);
    const rejected=install();
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stderr.toString()).toContain('Нет ожидания');
    expect(readlinkSync(join(root,'current'))).toBe('previous');
    const current=openDatabase(path);
    try { expect(current.query('SELECT * FROM recent_data').values()).toEqual([['after-install']]); }
    finally { current.close(); }
    expect(readFileSync(join(home,'actions'),'utf8')).toBe('stop\nstart\nstop\nstart\n');
  } finally { db.close(); rmSync(home,{recursive:true,force:true}); }
});
