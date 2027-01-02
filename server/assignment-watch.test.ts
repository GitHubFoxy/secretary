import {test,expect} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {openDatabase} from './database';
import {MessageQueue,ReportRoute} from './queue';
import {prepareWatch,reconcileAssignments} from './assignment-watch';
import {finishStep} from './commitments';
import type {Sessions} from './sessions';

test('Откат после завершения хода, рестарт и сбой записи дают одну проверку без исходной команды',()=>{
  const dir=mkdtempSync(tmpdir()+'/watch-');
  const path=dir+'/test.sqlite';
  let db=openDatabase(path);
  try {
    prepareWatch(db);
    db.run('ALTER TABLE assignment_watch DROP COLUMN failures');
    prepareWatch(db);
    expect(db.query("SELECT name FROM pragma_table_info('assignment_watch') WHERE name='failures'").values()).toEqual([['failures']]);
    db.run("INSERT INTO sessions(id,harness,model,folder,status) VALUES(2,'codex','model','/tmp','idle')");
    db.run('CREATE TABLE async_jobs(owner INTEGER,state TEXT,notified INTEGER)');
    db.run("INSERT INTO request_steps(id,session,kind,created) VALUES(100,1,'request',0)");
    db.run("INSERT INTO request_steps(id,session,kind,created,parent) VALUES(101,2,'send',0,100)");
    db.run("UPDATE request_steps SET state='accepted',turn_id=id WHERE id=101");
    finishStep(db,101,'failed',undefined,'Откат выпуска');
    db.close();
    db=openDatabase(path);
    prepareWatch(db);
    const queue=new MessageQueue(db,2,()=>{});
    const sessions={db,schedules:{cancelled:()=>false},get:()=>({
      enqueueAssignment(mode:'check'|'continue',text:string,parent:number,claim:{commit:(id:number)=>void;updateTicket?:string}){
        queue.add(text,[],false,false,undefined,[],{origin:{kind:'resume',parent},system:true,route:ReportRoute.Secretary,...claim});
      }
    })} as unknown as Sessions;
    const now=Date.now();
    reconcileAssignments(sessions,now);
    expect(queue.length).toBe(0);
    db.run("CREATE TRIGGER broken BEFORE INSERT ON pending_messages BEGIN SELECT RAISE(ABORT,'disk'); END");
    reconcileAssignments(sessions,now+70000);
    db.run('DROP TRIGGER broken');
    reconcileAssignments(sessions,now+70001);
    expect(queue.length).toBe(0);
    reconcileAssignments(sessions,now+140000);
    reconcileAssignments(sessions,now+900000);
    expect(queue.length).toBe(1);
    expect(queue.peek()[0].text).toContain('№101');
    expect(queue.peek()[0].text).not.toContain('Откат выпуска');
    db.close();
    db=openDatabase(path);
    prepareWatch(db);
    reconcileAssignments({...sessions,db} as Sessions,now+1000000);
    expect(db.query('SELECT count(*) FROM pending_messages').values()).toEqual([[1]]);
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});
