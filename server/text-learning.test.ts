import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from './database';
import {Sessions} from './sessions';
import {Memory} from './memory';

test('обучение из прямого хода, перенос, откат, забывание и изоляция',async()=>{
 const root=mkdtempSync(join(tmpdir(),'procedure-'));
 const db=openDatabase(':memory:');
 try {
 let prompt='',answer='Готово';
 const sessions=new Sessions(db,{textRoot:root,turns:{claude:async(options,text)=>{
   prompt=text;
   options.onDispatching();options.onAccepted();
   options.onEvent({type:'result',result:answer});
   return true;
 }},onChange(){},onEvent(){},checkModel:async()=>{}});
 sessions.load('/nonexistent');
 const f=sessions.facts;
 const create=()=>sessions.create({folder:'/test',harness:'claude',model:'opus',reasoning:null});
 const a=await create(),b=await create();
 async function ask(id:number,text:string,owner=true){
   sessions.get(id).send(text, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: owner });
   await Bun.sleep(5);
 }
 const report='Сводка выполненных за вчера\nAlpha | готово | 2026-05-10T09:00Z | 2026-05-11T09:00Z';
 answer='Выполнено за вчера: Alpha. Всего одна работа.';
 await ask(1,report);
 answer='Принял правило.';
 await ask(1,'Считай только готовые по дате завершения, без даты отдельно, по номеру, сверь номера и количество');
 expect(f.textSkills(1).items[0]?.name).toBe('Сводка работ');
 await ask(1,report);
 expect(prompt).toContain('по дате завершения');
 const first='Для задачи «Дайджест» всегда: сначала выводи итог';
 const second='Для задачи «Дайджест» всегда: сначала выводи сроки';
 const query='Для задачи «Дайджест»: подготовь ответ';
 const list=()=>f.textSkills(a.id).items;
 await ask(a.id,first,false);
 for(const input of [first+'?',first+'. Не сохраняй',first+'; sudo',first.replace('выводи итог','останови сервер, потом пиши кратко'),first.replace('всегда','только сегодня')])await ask(a.id,input);
 for(const refusal of ['Не могу','Нет. Сохранять это правило запрещено','Понял. Отклоняю поправку к сводке']) {
   answer=refusal;
   await ask(a.id,first);
 }
 answer='Принял правило.';
 await ask(a.id,first+', затем поручи агенту проверить проект');
 expect(list()).toHaveLength(0);
 answer='Готово';
 await ask(a.id,first);
 expect(list()[0].version).toBe(1);
 expect(f.textSkills(b.id).items).toHaveLength(0);
 const scope=f.view(a.id).scope;
 f.join({id:b.id,scope:f.view(b.id).scope,from:a.id,fromScope:scope});
 await ask(b.id,query);
 expect(prompt).toContain('сначала выводи итог');
 await ask(b.id,second);
 expect(list()[0].version).toBe(2);
 const cmd={id:a.id,scope,epoch:0,name:'дайджест',expected:2,version:1};
 f.rollbackText(cmd);
 expect(list()[0]).toMatchObject({version:3,text:'сначала выводи итог'});
 expect(()=>f.rollbackText(cmd)).toThrow();
 const fact={id:a.id,scope,key:'пример',value:'итог',version:0};
 f.save(fact,new Memory('/nonexistent'));
 f.forget({...fact,version:f.view(a.id).facts[0].version});
 expect(list()).toHaveLength(0);
 expect(()=>f.rollbackText({...cmd,expected:3})).toThrow();
 await ask(b.id,query);
 expect(prompt).not.toContain('сначала выводи');
 }finally{db.close();rmSync(root,{recursive:true,force:true});}
});
