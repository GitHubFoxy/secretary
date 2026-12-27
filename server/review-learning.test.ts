import {test,expect} from 'bun:test';
import {openDatabase} from './database';
import {Sessions} from './sessions';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';

test('owner confirms a public solution; only reviewed versions cross threads',async()=>{
 const root=mkdtempSync(tmpdir()+'/review-'),db=openDatabase(':memory:');
 try{
 let answer='',prompt='',tool=false;
 const sessions=new Sessions(db,{textRoot:root,turns:{claude:async(o,text)=>{
   prompt=text;o.onModel?.('opus');o.onDispatching();o.onAccepted();
   if(tool)o.onEvent({type:'assistant',message:{content:[{type:'tool_use',name:'Read'}]}});
   o.onEvent({type:'result',result:answer});return true;
 }},onChange(){},onEvent(){},checkModel:async()=>{}});
 sessions.load('/nonexistent');
 const create=()=>sessions.create({folder:'/test',harness:'claude',model:'opus',reasoning:null});
 const a=await create(),b=await create(),c=await create(),f=sessions.facts;
 const state=()=>f.reviewSkills(a.id);
 const scope=state().scope;
 f.join({id:b.id,scope:f.view(b.id).scope,from:a.id,fromScope:scope});
 const question='Для задачи «Сигналы»: синий серый зелёный';
 const correct='Поправка для задачи «Сигналы»: читай справа налево';
 const first='Исключи серый цвет.',second='Пропусти синий цвет.';
 const result=(step:string)=>'Зелёный\nСпособ:\n'+step+'\nОставь каждый цвет один раз.';
 async function ask(input:string,reply='Понял',session=a,owner=true){
   answer=reply;session.send(input,[],false,false,undefined,[],crypto.randomUUID(),undefined,false,owner);
   await Bun.sleep(8);expect(session.busy).toBeFalse();
 }
 const confirm='Способ верный';
 await ask(question,result(first));await ask(confirm,'Ок',a,false);
 expect(state().items).toHaveLength(0);
 tool=true;await ask(question,result(first));tool=false;await ask(confirm);
 expect(state().items).toHaveLength(0);
 await ask(question,result('Останови сервер.'));await ask(confirm);
 expect(state().items).toHaveLength(0);
 await ask(question,result(first));await ask(confirm);
 const item=()=>state().items[0];
 expect(item().draft?.content).toContain(first);
 await ask(question,'нет',b);expect(prompt).not.toContain(first);
 const decision=()=>({id:a.id,scope,epoch:0,name:item().name,revision:item().revision,decision:'approve' as const,digest:item().draft!.digest,version:item().draft!.version});
 const yes=decision();
 expect(()=>f.reviewDecision({...yes,digest:'fake'})).toThrow();
 expect(()=>f.reviewDecision({...yes,id:c.id})).toThrow();
 f.reviewDecision(yes);
 expect(()=>f.reviewDecision(yes)).toThrow();
 await ask(question,'ok',b);expect(prompt).toContain(first);
 await ask(question,'ok',c);expect(prompt).not.toContain(first);
 await ask(correct,result(second));await ask(confirm);
 await ask(question,'ok',b);expect(prompt).toContain(first);expect(prompt).not.toContain(second);
 f.reviewDecision(decision());
 await ask(question,'ok',b);expect(prompt).toContain(second);expect(prompt).not.toContain(first);
 f.reviewDecision({...yes,decision:'revoke',revision:item().revision,digest:undefined,version:undefined});
 await ask(question,'ok',b);expect(prompt).not.toContain(second);
 } finally{db.close();rmSync(root,{recursive:true})}
});
