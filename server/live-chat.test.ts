import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, writeEvent } from './database';
import { LiveBridge } from './live-bridge';
import { LiveChat } from './live-chat';
import { LiveTasks } from './live-tasks';
import { Sessions } from './sessions';

test('прежнее поручение в .secretary можно явно дополнить текстом из звонка только один раз', async () => {
  const root = mkdtempSync(join(tmpdir(),'call-'));
  const db = openDatabase(':memory:');
  try {
    const turns:string[] = [];
    const sessions = new Sessions(db, {
      turns:{claude:async (options,text)=>{
        options.onSessionId(options.resumeId ?? crypto.randomUUID());
        options.onDispatching();
        options.onAccepted();
        turns.push(text);
        return true;
      }},
      checkModel:async()=>{},onEvent(){},onChange(){},
    });
    mkdirSync(join(root,'.secretary'));
    sessions.load(join(root,'.secretary'));
    const {task} = await new LiveTasks(sessions,db).run('start',0,'Расписание','old');
    await Bun.sleep(0);
    const chat = new LiveChat(sessions,db);
    for (let i=0;i<2;i++) {
      const events:any[] = [];
      const bridge = new LiveBridge(new LiveTasks(sessions,db),()=>{},e=>events.push(e),()=>{},chat);
      bridge.offerRequest('same','В чат: Только четверг');
      expect(events[0].threads.map((t:any)=>t.id)).toEqual([1,task]);
      await bridge.decide({...events[0],thread:task,text:'Только четверг'});
      bridge.close();
      await Bun.sleep(0);
    }
    expect(turns.filter(t=>t.includes('Только четверг'))).toHaveLength(1);
  } finally {
    db.close();
    rmSync(root,{recursive:true,force:true});
  }
});

test('подробности передаются только после подтверждения актуального предпросмотра', async () => {
  const db = openDatabase(':memory:');
  const events:any[] = [], sent:any[] = [];
  const chat = new LiveChat({list:()=>[]} as any,db);
  const bridge = new LiveBridge({list:()=>[]} as any,e=>sent.push(e),e=>events.push(e),()=>{},chat);
  writeEvent(db,1,{type:'user',message:{content:'я'.repeat(500)+' конец'}});
  bridge.offerRequest('details','Расскажи подробнее про историю');
  await bridge.decide(events.at(-1));
  expect(events.at(-1).preview).toContain('конец');
  writeEvent(db,1,{type:'user',message:{content:'ещё'}});
  await bridge.decide(events.at(-1));
  const preview = events.at(-1);
  expect(preview.preview).toContain('ещё');
  expect(sent).toEqual([]);
  await bridge.decide(preview);
  expect(sent).toEqual([{type:'session.commentary.append',delegation_id:'details',content:preview.preview}]);
  bridge.close();
  db.close();
});
