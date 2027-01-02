import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveEvents } from './archive-events';
import { expect,test } from 'bun:test';
import { openDatabase,writeEvent } from './database';
import { grantKnowledge,knowledgeReply,publishKnowledge,revokeKnowledge } from './knowledge';

const question = 'Какая у меня завтра тренировка?';
const explain = 'Откуда ты это знаешь?';
function fixture(path=':memory:') {
  const db = openDatabase(path);
  db.run("INSERT INTO owner_settings VALUES('fastMode',1)");
  for (const id of [1,2,3])
    db.run("INSERT INTO sessions(id,folder,harness,model,status) VALUES(?,?,'claude','test','idle')",[id,'/test/'+id]);
  const zone = 'Pacific/Kiritimati';
  const day = new Date(Date.now()+38*3600000).toISOString().slice(0,10);
  const entry = {day,answer:'Три подхода по 12 повторов',source:'Редакция 1'};
  const validUntil = new Date(Date.now()+3600000).toISOString();
  const publish = (expected:number,entries=[entry])=>publishKnowledge(db,2,{key:'plan',expected,entries,validUntil});
  const read = (input=question)=>knowledgeReply(db,input);
  grantKnowledge(db,2,'plan',zone,[question]);
  return {db,entry,read,publish,validUntil};
}

test('Свой часовой пояс, новая редакция, перенос и отзыв действуют сразу',()=>{
  const {db,entry,read,publish} = fixture();
  expect(read()).toBeUndefined();
  publish(0);
  writeEvent(db,2,{type:'user',message:{content:[{type:'tool_result'}]}});
  const first = read()!;
  expect(first.text).toContain(entry.day);
  writeEvent(db,1,{type:'owner_reply',...first});
  writeEvent(db,1,{type:'skill_result'});
  expect(read(explain)?.text).toContain(entry.source);
  publish(1,[{...entry,answer:'Отдых',source:'Поправка'}]);
  const warning = read(explain)!;
  expect(warning.text).toContain('больше не подтверждён');
  writeEvent(db,1,{type:'owner_reply',...warning});
  expect(read(explain)).toEqual(warning);
  expect(read()?.text).toContain('Поправка');
  expect(read()?.text).not.toContain(entry.answer);
  expect(()=>publish(1)).toThrow();
  expect(()=>publish(2,[entry,entry])).toThrow();
  publish(2,[{...entry,day:'2099-01-01'}]);
  expect(read()).toBeUndefined();
  publish(3);
  publish(4,[]);
  expect(read()).toBeUndefined();
});

test('Конфликт полномочий, чужой Host, смена роли и отмена разрешения',()=>{
  const {db,read,publish} = fixture();
  publish(0);
  expect(fixture().read()).toBeUndefined();
  grantKnowledge(db,3,'other','UTC',[question]);
  expect(read()).toBeUndefined();
  revokeKnowledge(db,3,'other');
  expect(read()).toBeDefined();
  db.run('UPDATE sessions SET hidden=1 WHERE id=2');
  expect(read()).toBeUndefined();
  db.run('UPDATE sessions SET hidden=0 WHERE id=2');
  expect(()=>publish(1)).toThrow();
  expect(grantKnowledge(db,2,'plan','UTC',[question])).toBe(2);
  expect(()=>publish(0)).toThrow();
  expect(()=>publish(1)).toThrow();
  revokeKnowledge(db,2,'plan');
  expect(()=>publish(0)).toThrow();
  db.run('UPDATE sessions SET parent_id=3 WHERE id=2');
  expect(()=>grantKnowledge(db,2,'plan','UTC',[question])).toThrow();
});

test('Срок, смена дня, изменение источника и контекста исключают прежний ответ',()=>{
  const {db,entry,read,publish,validUntil} = fixture();
  publish(0);
  expect(knowledgeReply(db,question,Date.parse(validUntil))).toBeUndefined();
  expect(knowledgeReply(db,question,0)).toBeUndefined();
  expect(read('Не говори, '+question)).toBeUndefined();
  writeEvent(db,1,{type:'owner_reply',...read()});
  writeEvent(db,1,{type:'context_reset'});
  expect(read(explain)).toBeUndefined();
  writeEvent(db,2,{type:'user',queueId:42,message:{content:'Перенеси занятие'}});
  expect(read()).toBeUndefined();
  expect(()=>publish(1,[{...entry,source:''}])).toThrow();
  expect(()=>publish(1,[Object.assign({unknown:'private'},entry)])).toThrow();
  publish(1);
  writeEvent(db,2,{type:'delivery_uncertain',queueId:43});
  expect(read()).toBeUndefined();
});

test('Один источник не может подменить другой, включая границу суток',()=>{
  const {db,entry,validUntil} = fixture();
  const meeting = 'Что завтра в календаре?';
  grantKnowledge(db,3,'calendar','UTC',[meeting]);
  const midnight = new Date();
  midnight.setUTCHours(24,0,0,0);
  const day = midnight.toISOString().slice(0,10);
  const entries = [{day,answer:'Встреча в 16',source:'Календарь'}];
  expect(()=>publishKnowledge(db,2,{key:'calendar',expected:0,entries:[entry],validUntil})).toThrow();
  publishKnowledge(db,3,{key:'calendar',expected:0,entries,validUntil:new Date(Date.now()+86400000).toISOString()});
  expect(knowledgeReply(db,meeting,+midnight-1)?.text).toContain('Встреча в 16');
  expect(knowledgeReply(db,meeting,+midnight)).toBeUndefined();
});

test('Архив сохраняет источник Fast и не возвращает отменённый ответ после открытия БД',()=>{
  const dir = mkdtempSync(join(tmpdir(),'fast-archive-'));
  const path = join(dir,'test.sqlite');
  const {db,entry,publish,read,validUntil} = fixture(path);
  let current = db;
  try {
    publish(0);
    writeEvent(db,1,{type:'owner_reply',...read()});
    expect(archiveEvents(db,{keepRecent:0}).events).toBe(1);
    expect(read(explain)?.text).toContain(entry.source);
    writeEvent(db,2,{type:'user',queueId:42,message:{content:'Перенеси занятие'}});
    expect(read()).toBeUndefined();
    expect(archiveEvents(db,{keepRecent:0}).events).toBe(1);
    expect(read()).toBeUndefined();
    db.close();
    current = openDatabase(path);
    expect(knowledgeReply(current,question)).toBeUndefined();
    expect(knowledgeReply(current,explain)?.text).toContain('больше не подтверждён');
    publishKnowledge(current,2,{key:'plan',expected:1,entries:[{...entry,answer:'Отдых'}],
      validUntil});
    expect(knowledgeReply(current,question)?.text).toContain('Отдых');
  } finally {
    current.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
