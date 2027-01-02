import {expect, test} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase, writeEvent} from './database';
import {chatMessage, chatPage, cleanMessage, ownerQueue} from './chat';

test('Чистая лента — миграция, страницы, перезапуск, выключение и изоляция', () => {
  const dir = mkdtempSync(join(tmpdir(),'clean-chat-'));
  const path = join(dir,'test.sqlite');
  let db = openDatabase(path);
  try {
    const reply = (event:object) => {
      const cursor = writeEvent(db,1,event);
      db.run('INSERT INTO secretary_replies(cursor,session_id,seen) VALUES (?,1,1)', [cursor]);
    };
    db.run('DROP TABLE owner_chat_migration');
    db.run("INSERT INTO owner_settings VALUES ('experimentalMode',1)");
    reply({type:'result',result:'Прежний ответ'});
    reply({type:'owner_reply',text:'Прежний инструмент'});
    reply({type:'owner_reply',text:'Служебное',service:true});
    writeEvent(db,1,{type:'result',result:'Без подтверждения'});
    db.close();
    db = openDatabase(path);
    reply({type:'result',result:'Поздний финал'});
    reply({type:'owner_reply',text:'Резерв',replySource:'fallback'});
    const page = (before?:number) => chatPage(db,1,before,undefined,true);
    for (let i=0;i<20;i++) writeEvent(db,1,{type:'owner_reply',replySource:'tool',text:String(i)});
    for (let i=0;i<240;i++) writeEvent(db,1,{type:'user',message:{content:'[report #7 codex /tmp] отчёт'}});
    writeEvent(db,2,{type:'user',message:{content:'[report #7 codex /tmp] отчёт'}});
    const rows = db.query('SELECT count(*) FROM events').values();
    expect(page().messages.map(m=>m.text)).toEqual(Array.from({length:20},(_,i)=>String(i)));
    expect(page().hasMore).toBe(true);
    expect(page(page().messages[0].cursor).messages.map(m=>m.text)).toEqual(['Прежний инструмент','Поздний финал']);
    expect(chatPage(db,1).messages.at(-1)?.kind).toBe('report');
    expect(chatPage(db,2,undefined,undefined,true).messages.at(-1)?.kind).toBe('report');
    db.close();
    db = openDatabase(path);
    expect(db.query("SELECT enabled FROM owner_settings WHERE name='experimentalMode'").values()).toEqual([[1]]);
    expect(page(page().messages[0].cursor).messages.map(m=>m.text)).toEqual(['Прежний инструмент','Поздний финал']);
    expect(db.query('SELECT count(*) FROM events').values()).toEqual(rows);
  } finally { db.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('WebSocket и история пропускают адресные ответы, файлы, согласия и сбои доставки', () => {
  const db = openDatabase(':memory:');
  const project = (event:object) => cleanMessage(db,event,chatMessage(event));
  for (const event of [
    {type:'owner_reply',replySource:'tool',text:'NO_REPLY'},
    {type:'owner_reply',replySource:'intro',text:'Начинаю'},
    {type:'owner_reply',replySource:'tool',voice:true,text:'Звонок'},
    {type:'user',message:{content:'[по расписанию] задача'}},
    {type:'user',message:{content:'[report #7 codex /tmp] итог'}},
    {type:'error',message:'внутренняя ошибка'},
    {method:'item/completed',params:{item:{type:'agentMessage',phase:'commentary',text:'ход'}}},
  ]) expect(project(event)).toBeNull();
  for (const event of [
    {type:'user',clientMessageId:'A',files:[{name:'a.txt'}]},
    {type:'owner_reply',replySource:'tool',text:'Итог'},
    {type:'agent_files',files:[{name:'b.txt'}]},
    {type:'delivery_uncertain',clientMessageId:'B',text:'Вопрос'},
    {type:'error',clientMessageIds:['B'],message:'нет подтверждения'},
    {type:'sudo_request',id:'C',command:'test',reason:'проверка'},
  ]) expect(project(event)?.cleanVisible).toBe(true);
  expect(ownerQueue([{clientMessageId:'A'},{system:true},{callId:'1'},{}])).toEqual([{clientMessageId:'A'}]);
  db.close();
});

test('Явный виджет виден онлайн и в истории чистого чата без журнала инструмента', () => {
  const db = openDatabase(':memory:');
  try {
    const event = {type:'visual', title:'Сравнение', html:'<button>Выбрать</button>'};
    const visible = {kind:'visual', cleanVisible:true, title:event.title, html:event.html};
    const cursor = writeEvent(db,1,event);
    expect(cleanMessage(db,event,chatMessage(event),cursor)).toEqual(visible);
    for (const hidden of [{...event,service:true},{...event,callId:'voice'},{...event,system:true},
      {type:'result',result:'Внутренний итог'}, {type:'tool',name:'html_render'}]) {
      writeEvent(db,1,hidden);
      expect(cleanMessage(db,hidden,chatMessage(hidden))).toBeNull();
    }
    expect(chatPage(db,1,undefined,undefined,true).messages).toEqual([{...visible,cursor}]);
  } finally { db.close(); }
});

test('preview_html в Мессенджере онлайн и в истории содержит только карточку', () => {
  const db = openDatabase(':memory:');
  try {
    const card = {kind:'artifact', id:crypto.randomUUID(), title:'Карточка', version:1, cleanVisible:true};
    const event = {type:'html_document', id:card.id, title:card.title, version:1, html:'private'};
    const project = (e:object) => cleanMessage(db,e,chatMessage(e));
    expect(project(event)).toEqual(card);
    const cursor = writeEvent(db,1,event);
    for (const extra of [{system:true},{reportId:'id'},{progress:true},{service:true},{internalAnswer:true},{version:0},{id:''}]) {
      const hidden = {...event,...extra};
      expect(project(hidden)).toBeNull();
      writeEvent(db,1,hidden);
    }
    expect(chatPage(db,1,undefined,undefined,true).messages.map(({cursor,...m})=>m)).toEqual([card]);
    expect(chatPage(db,1).messages.find(m=>m.cursor===cursor)).toMatchObject({kind:'artifact',id:card.id});
  } finally {db.close();}
});
