import {expect, test} from 'bun:test';
import {openDatabase, writeEvent} from './database';
import {catchUp, confirmReply, flushReplies, publishUnread, replies, replyHello, restoreReplies, unreadCounts, unreadReply} from './replies';

const tool = (text:string) => ({type:'owner_reply',replySource:'tool',text});
function fixture() {
  const db = openDatabase(':memory:');
  restoreReplies(db);
  const mode = (enabled:boolean) => db.run("INSERT OR REPLACE INTO owner_settings VALUES ('experimentalMode',?)",[Number(enabled)]);
  const add = (event:object,sessionId=1) => {
    const cursor = writeEvent(db,sessionId,event);
    confirmReply(db,{cursor,sessionId,seen:false});
    return cursor;
  };
  return {db,mode,add};
}

test('чистая лента: подтверждённые ответы сохраняются, новые уведомления только от инструмента', async()=>{
  const {db,mode,add}=fixture();
  try {
    const old=add({type:'result',result:'Прежний ответ'});
    const legacy=add({type:'owner_reply',text:'Ранее показан'});
    db.run('UPDATE owner_chat_migration SET through_cursor=?',[legacy]);
    mode(true);
    const hidden=[
      {type:'result',result:'финал'}, {type:'opencode_result',text:'финал'},
      {type:'agy_result',text:'финал'}, {method:'item/completed',params:{item:{type:'agentMessage',text:'финал'}}},
      {type:'owner_reply',text:'без источника'}, {...tool('запасной'),replySource:'fallback'},
      ...['service','voice','delegationIntro','report','reportId','internalAnswer'].map(key=>({...tool(key),[key]:true})),
      tool('[report #3 codex /tmp/demo] итоги'),tool('NO_REPLY'),tool('  '),
    ].map(event=>add(event));
    const visible=add(tool('Ответ владельцу'));
    add({type:'result',result:'Другой чат'},2);
    expect(unreadCounts(db).counts).toEqual({1:2,2:1});
    expect(replies(db,0).items.map(x=>x.cursor)).toEqual([legacy,visible]);
    for (const cursor of hidden) expect(unreadReply(db,cursor)).toBeNull();
    const sent:object[]=[];
    for(const cursor of [...hidden,visible]) await publishUnread(db,{type:'secretary_reply',cursor,text:'подмена'},msg=>sent.push(msg),performance.now()-1000);
    expect(sent).toEqual([{type:'secretary_reply',cursor:visible,text:'Ответ владельцу',replySource:'tool'}]);
    expect(db.query('SELECT count(*) FROM events').values()[0][0]).toBe(hidden.length+4);
    mode(false);
    expect(replies(db,0).items.map(x=>x.cursor)).toEqual([old,legacy,visible]);
  } finally {db.close();}
});

test('чистая лента: повтор квитанции и одинаковые ответы в одном ходе дают одно уведомление',()=>{
  const {db,mode,add}=fixture();
  try {
    mode(true);
    const direct=(cursor:number)=>flushReplies(db,{cursor,sessionId:1,seen:false});
    const first=writeEvent(db,1,tool('Принято'));
    expect(direct(first)).toHaveLength(1);
    expect(direct(first)).toHaveLength(0);
    expect(confirmReply(db,{cursor:first,sessionId:1,seen:false})).toHaveLength(0);
    expect(direct(writeEvent(db,1,{...tool('Вступление'),delegationIntro:true}))).toHaveLength(0);
    expect(direct(writeEvent(db,1,{...tool('Принято'),replySource:'fallback'}))).toHaveLength(0);
    add(tool('Принято'));
    writeEvent(db,1,{type:'user',message:{content:'следующая просьба'}});
    const second=add(tool('Принято'));
    expect(replies(db,0).items.map(x=>x.cursor)).toEqual([first,second]);
  } finally {db.close();}
});

test('чистая лента: скрытые архивные записи не занимают страницу, курсор проходит до конца',async()=>{
  const {db,mode}=fixture();
  try {
    mode(true);
    function legacy(event:object) {
      const cursor=writeEvent(db,1,event);
      db.run('INSERT INTO secretary_replies(cursor,session_id,seen) VALUES (?,1,0)',[cursor]);
      return cursor;
    }
    const ids=[];
    for(let i=0;i<11;i++) {
      legacy({...tool('голос'),voice:true});
      legacy({...tool('отчёт'),replySource:'fallback'});
      ids.push(legacy(tool('ответ '+i)));
    }
    const last=legacy({...tool('служебное'),service:true});
    restoreReplies(db);
    db.run('UPDATE reply_times SET registered_at=0');
    expect(unreadCounts(db).counts).toEqual({1:11});
    const page=await catchUp(db,0,'test');
    expect(page.items.map(x=>x.cursor)).toEqual(ids.slice(0,10));
    expect(page.hasMore).toBe(true);
    const tail=await catchUp(db,page.through,'test');
    expect(tail.items.map(x=>x.cursor)).toEqual(ids.slice(10));
    expect(tail.through).toBe(last);
    expect(tail.hasMore).toBe(false);
    expect(replyHello(db).replyCursor).toBe(last);
  } finally {db.close();}
});

test('чистая лента: повтор публикации не мешает догоняющей выдаче и чтению на другом устройстве',async()=>{
  const {db,mode,add}=fixture();
  try {
    mode(true);
    const cursor=add(tool('Итог'));
    const event={type:'secretary_reply' as const,cursor,text:'Итог'};
    const sent:object[]=[];
    const send=()=>publishUnread(db,event,msg=>sent.push(msg),performance.now()-1000);
    await Promise.all([send(),send()]);
    expect(sent).toHaveLength(1);
    expect(replies(db,0).items).toHaveLength(1);
    db.run('UPDATE secretary_replies SET seen=1 WHERE cursor=?',[cursor]);
    expect(replies(db,0).items).toEqual([]);
    expect(unreadCounts(db).counts).toEqual({});
  } finally {db.close();}
});

test('чистая лента: подтверждение до смены режима переживает сбой регистрации',()=>{
  const {db,mode}=fixture();
  try {
    const cursor=writeEvent(db,1,{type:'owner_reply',text:'сохранённый ответ'});
    db.exec("CREATE TEMP TRIGGER fail BEFORE INSERT ON secretary_replies BEGIN SELECT RAISE(FAIL,'disk'); END");
    expect(()=>confirmReply(db,{cursor,sessionId:1,seen:false})).toThrow('disk');
    db.run('UPDATE owner_chat_migration SET through_cursor=?',[cursor]);
    mode(true);
    db.exec('DROP TRIGGER fail');
    restoreReplies(db);
    const next=writeEvent(db,1,tool('явный ответ'));
    expect(flushReplies(db,{cursor:next,sessionId:1,seen:false})).toHaveLength(1);
    expect(replies(db,0).items).toEqual([
      {cursor,text:'сохранённый ответ',confirmed:true},
      {cursor:next,text:'явный ответ',replySource:'tool'},
    ]);
  } finally {db.close();}
});

test('смена режима сохраняет подтверждённый финал в счётчиках, WS и истории уведомлений',async()=>{
  const {db,mode,add}=fixture();
  try {
    const cursor=add({type:'result',result:'обычный'});
    expect(unreadCounts(db).counts).toEqual({1:1});
    mode(true);
    const item={cursor,text:'обычный',confirmed:true};
    expect(unreadCounts(db).counts).toEqual({1:1});
    expect(replies(db,0).items).toEqual([item]);
    const sent:object[]=[];
    await publishUnread(db,{type:'secretary_reply',cursor,text:'обычный'},msg=>sent.push(msg),performance.now()-1000);
    expect(sent).toEqual([{type:'secretary_reply',...item}]);
    mode(false);
    expect(unreadCounts(db).counts).toEqual({1:1});
    expect(replies(db,0).items).toEqual([item]);
  }finally{db.close();}
});

test('изолированные ответы не попадают в старые уведомления, счётчики или WS',async()=>{
  const {db,mode}=fixture();
  try {
    for(const flag of ['summaryPilot','liveTranscript']){
      const cursor=writeEvent(db,1,{...tool('скрыто'),[flag]:true});
      db.run('INSERT INTO secretary_replies(cursor,session_id,seen) VALUES (?,1,0)',[cursor]);
      db.run('UPDATE owner_chat_migration SET through_cursor=?',[cursor]);
      mode(true);
      expect(unreadCounts(db).counts).toEqual({});
      expect(replies(db,0).items).toEqual([]);
      expect(unreadReply(db,cursor)).toBeNull();
      mode(false);
      expect(unreadCounts(db).counts).toEqual({});
    }
  } finally {db.close()}
});

test('после выхода из чистого режима старые служебные ответы не помечены как уже доступные в нём',()=>{
  const {db,mode,add}=fixture();
  try {
    const intro=add({type:'owner_reply',replySource:'intro',text:'Вступление'});
    const failure=add({type:'owner_reply',replySource:'failure',text:'Сбой'});
    db.run('UPDATE owner_chat_migration SET through_cursor=?',[failure]);
    mode(true);
    expect(replies(db,0)).toEqual({items:[],through:failure,hasMore:false});
    mode(false);
    expect(replies(db,0).items).toEqual([
      {cursor:intro,text:'Вступление'},
      {cursor:failure,text:'Сбой'},
    ]);
  } finally {db.close()}
});

test('обычный ответ до смены режима даёт одно уведомление в чистой ленте',()=>{
  const {db,mode}=fixture();
  try {
    const cursor=writeEvent(db,1,{type:'result',result:'Ответ'});
    mode(true);
    expect(confirmReply(db,{cursor,sessionId:1,seen:false,standardTurn:true})).toHaveLength(1);
    const item={cursor,text:'Ответ',confirmed:true};
    expect(unreadReply(db,cursor)).toEqual(item);
    mode(false);
    expect(unreadReply(db,cursor)).toEqual(item);
  } finally {db.close();}
});

test('после выключения сохраняется признак старых ответов за пределами последних 256',()=>{
  const {db,mode,add}=fixture();
  try {
    const first=add({type:'owner_reply',text:'Первый'});
    const intro=add({...tool('Вступление'),replySource:'intro'});
    for(let i=0;i<257;i++)add({type:'owner_reply',text:String(i)});
    db.run('UPDATE owner_chat_migration SET through_cursor=?',[replyHello(db).replyCursor]);
    mode(true);
    expect(unreadReply(db,intro)).toBeNull();
    mode(false);
    expect(replies(db,0).items.slice(0,2)).toEqual([{cursor:first,text:'Первый',confirmed:true},{cursor:intro,text:'Вступление'}]);
  } finally {db.close();}
});
