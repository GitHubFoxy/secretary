import {expect, test} from 'bun:test';
import {openDatabase, writeEvent} from './database';
import {catchUp, confirmReply, publishUnread, restoreReplies} from './replies';
import {clientNotice, noticeHistory, receiptFields, recordNotice, replyStates} from './notification-log';

function fixture() {
  const db=openDatabase(':memory:');
  restoreReplies(db);
  const add=()=>{
    const cursor=writeEvent(db,1,{type:'result',result:'синтетика'});
    confirmReply(db,{cursor,sessionId:1,seen:false});
    return cursor;
  };
  return {db,add};
}

test('просмотр на границе страницы убирает только видимый ответ, новые события не перескакивают окно',async()=>{
  const {db,add}=fixture();
  const ids=Array.from({length:11},add);
  const fetching=catchUp(db,0,'phone');
  db.run('UPDATE secretary_replies SET seen=1 WHERE cursor=?',[ids[9]]);
  const next=add();
  const first=await fetching;
  expect(first.through).toBe(ids[9]);
  expect(first.hasMore).toBe(true);
  expect(first.items.map(item=>item.cursor)).toEqual(ids.slice(0,9));
  const second=await catchUp(db,first.through,'phone');
  expect(second.items.map(item=>item.cursor)).toEqual([ids[10],next]);
  expect(second.hasMore).toBe(false);
  expect(replyStates(db,ids).seen).toEqual([ids[9]]);
  db.close();
});

test('уведомление не подтверждает просмотр, журнал ограничен и удаляется с событием',async()=>{
  const {db,add}=fixture();
  const cursor=add();
  const cmd={id:1,cursor,device:'android',reason:'shown'};
  clientNotice(db,cmd,'phone');
  expect(receiptFields(db,cursor,'agent').seenAt).toBeNull();
  expect(()=>clientNotice(db,{...cmd,reason:'произвольная строка'},'phone')).toThrow();
  expect(()=>replyStates(db,Array(129).fill(cursor))).toThrow();
  db.run('UPDATE secretary_replies SET seen=1 WHERE cursor=?',[cursor]);
  let sent=false;
  await publishUnread(db,{type:'secretary_reply',cursor,text:'ответ'},()=>{sent=true},performance.now()-1000);
  expect(sent).toBe(false);
  expect(noticeHistory(db,cmd).events.at(-1)).toMatchObject({reason:'suppressed'});
  db.transaction(()=>{for(let i=0;i<4100;i++) recordNotice(db,cursor,'published')})();
  expect(db.query('SELECT count(*) FROM notification_log').values()[0][0]).toBe(4096);
  db.run('DELETE FROM events WHERE rowid=?',[cursor]);
  expect(db.query('SELECT count(*) FROM notification_log').values()[0][0]).toBe(0);
  expect(()=>noticeHistory(db,cmd)).toThrow();
  db.close();
});

test('удаление во время синхронизации не оставляет диагностику',async()=>{
  const {db,add}=fixture();
  const cursor=add();
  const fetching=catchUp(db,0,'phone');
  db.run('DELETE FROM events WHERE rowid=?',[cursor]);
  await fetching;
  expect(db.query('SELECT count(*) FROM notification_log').values()[0][0]).toBe(0);
  db.close();
});
