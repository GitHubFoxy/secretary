import {expect,test} from 'bun:test';
import {openDatabase, writeEvent} from './database';
import {grantDataset,grantKnowledge,knowledgeReply,publishKnowledge,revokeKnowledge} from './knowledge';
import {localDay,queryDay,shift} from './knowledge-query';

test('Местный календарь, переходы DST и календарные границы',()=>{
  const now=Date.parse('2028-03-26T22:30Z');
  expect(localDay('Europe/Paris',now)).toBe('2028-03-27');
  expect(localDay('America/New_York',now)).toBe('2028-03-26');
  expect(shift('2028-02-28',1)).toBe('2028-02-29');
  const ask=(q:string)=>queryDay(q,['лекция'],'2028-03-27',false)?.day;
  expect(ask('Какие лекции у меня в четверг?')).toBe('2028-03-30');
  expect(ask('Расскажи о лекции 31 февраля')).toBeUndefined();
  expect(queryDay('Какие занятия завтра?',['занятие'],'2028-03-27',false)?.day).toBe('2028-03-28');
  expect(ask('Напомни завтра про лекцию')).toBeUndefined();
  expect(ask('Лекции с 12 марта')).toBeUndefined();
  expect(ask('Покажи лекции за 29 февраля')).toBe('2028-02-29');
  expect(ask('Лекция через два дня')).toBe('2028-03-29');
  for(const q of ['«Лекции завтра»','Не показывай лекции завтра','Лекции завтра или вчера','Если лекции сегодня','Лекции завтра у коллеги','Удали лекцию завтра'])
    expect(ask(q)).toBeUndefined();
});

test('Несколько наборов, смена темы, уточнение, исправление и повторная проверка прав',()=>{
  const db=openDatabase(':memory:');
  db.run("INSERT INTO owner_settings VALUES('fastMode',1)");
  const now=Date.now();
  const day=localDay('UTC',now);
  const post=(id:number,key:string,expected=0)=>publishKnowledge(db,id,{key,expected,
    validUntil:new Date(now+600000).toISOString(),
    entries:[0,1,2].map(n=>({day:shift(day,n),answer:key+n,source:'Редакция '+key+n}))});
  for (const [id,key,label] of [[2,'lesson','лекция'],[3,'trip','поездка']] as const) {
    db.run("INSERT INTO sessions(id,folder,harness,model,status) VALUES(?,?,'claude','opus','idle')",[id,'/test/'+id]);
    grantDataset(db,id,key,'UTC',[label]);
    post(id,key);
  }
  const read=(text:string,client='one')=>knowledgeReply(db,text,Date.now(),client);
  const ask=(text:string)=>{
    const event=read(text)!;
    writeEvent(db,1,{type:'owner_reply',...event});
    return event.text;
  };
  expect(ask('Подскажи, какие лекции сегодня?')).toContain('lesson0');
  expect(read('А завтра?','two')).toBeUndefined();
  expect(read('Какой источник?','two')).toBeUndefined();
  expect(ask('А завтра?')).toContain('lesson1');
  expect(ask('Точнее, послезавтра')).toContain('lesson2');
  expect(ask('Откуда эти данные?')).toContain('Редакция lesson2');
  expect(ask('Что у меня по поездкам на сегодня?')).toContain('trip0');
  expect(ask('Источник?')).toContain('Редакция trip0');
  post(3,'trip',1);
  expect(read('Источник?')).toBeUndefined();
  expect(read('А завтра?')).toBeUndefined();
  grantDataset(db,2,'other','UTC',['поездки']);
  expect(read('Поездки сегодня')).toBeUndefined();
  revokeKnowledge(db,2,'other');
  expect(ask('Поездки сегодня')).toContain('trip0');
  revokeKnowledge(db,3,'trip');
  expect(read('Источник?')).toBeUndefined();
  grantKnowledge(db,3,'old','UTC',['Какие завтра поездки?']);
  post(3,'old');
  expect(read('Покажи поездки завтра')).toBeUndefined();
  expect(read('Какие завтра поездки?')?.text).toContain('old1');
});
