import {expect, test} from 'bun:test';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from './database';
import {todoAccess,todos} from './todos';
import {migrate} from '../scripts/user-todo-backlog';

test('User TODO: один список, пакет атомарен, версия защищает от устаревшей правки',()=>{
  const db=openDatabase(':memory:');
  let updates=0;
  const store=todoAccess(db,()=>updates++);
  const add={action:'add',texts:['Купить хлеб','Отправить макет'],project:'Дом'};
  const [a,b]=store.run(add).items;
  expect(()=>store.run({...add,texts:['Купить сыр',' купить   ХЛЕБ ']})).toThrow('Уже есть');
  expect(store.run({action:'list'}).items).toHaveLength(2);
  expect(store.run({action:'list',project:'Дом',query:'МАКЕТ'}).items).toEqual([b]);
  const edit={action:'edit',id:a.id,status:'doing',version:a.version};
  const [next]=store.run(edit).items;
  expect(()=>store.run(edit)).toThrow('изменилось');
  expect(()=>store.run({...edit,action:'delete'})).toThrow('изменилось');
  expect(store.run({action:'get',id:a.id}).items[0]).toEqual(next);
  expect(updates).toBe(2);
  db.close();
});

test('User TODO: журнал, подпункты, повторный импорт и безопасный откат',()=>{
  const dir=mkdtempSync(join(tmpdir(),'todo-'));
  const db=openDatabase(join(dir,'host.db'));
  try {
    writeFileSync(join(dir,'backlog.md'),'# Бэклог\n## Дом\n1. Полка\n    - Замерить\n');
    writeFileSync(join(dir,'log.md'),'## Действия\n- Создано дело\n## Архив выполненных задач\n- Заказ. Выполнено: 2026-01-03.');
    const run=(action:string,name='copy')=>migrate(db,dir,action,join(dir,name));
    const list=()=>todos(db,{action:'list'}).items;
    const add=(text:string)=>todos(db,{action:'add',texts:[text]});
    add('Своё дело');
    db.run('INSERT INTO events(rowid,session_id,json,time) VALUES(777,1,?,?)',['{}','time']);
    expect(run('import')).toMatchObject({open:1,done:1,actions:1});
    const backup=openDatabase(join(dir,'copy','before.sqlite'));
    expect(backup.query('SELECT rowid FROM events').get()).toEqual({rowid:777});
    backup.close();
    expect(list()[1]).toMatchObject({project:'Дом',text:'Полка\n    - Замерить'});
    expect(list()[2].status).toBe('done');
    run('import','again');
    expect(list()).toHaveLength(3);
    add('После переноса');
    run('rollback');
    expect(list().map(t=>t.text)).toEqual(['Своё дело','После переноса']);
    run('import','second');
    todos(db,{action:'edit',id:list()[2].id,version:1,text:'Изменено'});
    expect(()=>run('rollback')).toThrow('изменились');
    expect(()=>run('import','third')).toThrow('изменились');
    expect(list()[2].text).toBe('Изменено');
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});
