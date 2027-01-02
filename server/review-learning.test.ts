import {Memory} from './memory';
import {test,expect} from 'bun:test';
import {openDatabase} from './database';
import {Sessions} from './sessions';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';

test('owner confirms a public solution; only reviewed versions cross threads',async()=>{
 const root=mkdtempSync(tmpdir()+'/review-'),db=openDatabase(':memory:');
 try{
 let answer='',prompt='',tool=false,conflict=false;
 const sessions=new Sessions(db,{textRoot:root,turns:{claude:async(o,text)=>{
   prompt=text;o.onSessionId(crypto.randomUUID());o.onModel?.('opus');o.onDispatching();o.onAccepted();
   if(conflict)o.onEvent({type:'result',result:'NO_REPLY'});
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
   answer=reply;session.send(input, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: owner });
   await Bun.sleep(8);expect(session.busy).toBeFalse();
 }
 const confirm='Способ верный';
 await ask(question,result(first));await ask(confirm,'Ок',a,false);
 expect(state().items).toHaveLength(0);
 conflict=true;await ask(question,result(first));conflict=false;await ask(confirm);
 expect(state().items).toHaveLength(0);
 await ask(question,result(first));a.configure('claude','other',null);a.configure('claude','opus',null);await ask(confirm);
 expect(state().items).toHaveLength(0);
 tool=true;await ask(question,result(first));tool=false;await ask(confirm);
 expect(state().items).toHaveLength(0);
 await ask(question,result('Останови сервер.'));await ask(confirm);
 expect(state().items).toHaveLength(0);
 await ask('Для задачи «Другое»: проверь цвета',result(first));
 await ask('Для задачи «Другое» всегда: пиши кратко','Принял правило.',b);
 await ask(confirm);
 expect(state().items).toHaveLength(0);
 const previousB=b.info.harness_session_id;const previousResume=a.info.harness_session_id;
 await ask(question,result(first));await ask(confirm);
 expect(a.info.harness_session_id).toBe(previousResume);
 const item=()=>state().items[0];
 expect(item().draft?.content).toContain(first);
 await ask(question,'нет',b);expect(prompt).not.toContain(first);
 const decision=()=>({id:a.id,scope,epoch:0,name:item().name,revision:item().revision,decision:'approve' as const,digest:item().draft!.digest,version:item().draft!.version});
 const yes=decision();
 expect(()=>f.reviewDecision({...yes,digest:'fake'})).toThrow();
 expect(()=>f.reviewDecision({...yes,id:c.id})).toThrow();
 f.reviewDecision(yes);
 expect(()=>f.reviewDecision(yes)).toThrow();
 await ask('Для задачи «Сигналы» всегда: пиши кратко','Принял правило.');
 expect(f.textSkills(a.id).items.map(x=>x.name)).toEqual(['другое']);
 await ask(question,'ok',b);expect(prompt).toContain(first);
 expect(b.info.harness_session_id).toBe(previousB);
 await ask('Другая задача','ok',b,false);expect(prompt).not.toContain(first);
 await ask(question,'ok',c);expect(prompt).not.toContain(first);
 await ask(correct,result(second));await ask(confirm);
 await ask(question,'ok',b);expect(prompt).toContain(first);expect(prompt).not.toContain(second);
 f.reviewDecision(decision());
 await ask(question,'ok',b);expect(prompt).toContain(second);expect(prompt).not.toContain(first);
 f.reviewDecision({...yes,decision:'revoke',revision:item().revision,digest:undefined,version:undefined});
 await ask(question,'ok',b);expect(prompt).not.toContain(second);
 } finally{db.close();rmSync(root,{recursive:true})}
});

test('blind controls require different verified inputs, preserve approval and isolate unrelated threads',async()=>{
 const root=mkdtempSync(tmpdir()+'/checked-'),db=openDatabase(':memory:');
 try {
  let answer='',prompt='',tool=false;
  const sessions=new Sessions(db,{textRoot:root,turns:{claude:async(o,text)=>{
    if(text.includes('На первой строке только итог') && (o.mcpUrl || o.mcpToken || o.mcpRoot || o.todoKey)) throw Error('review capability');
    prompt=text;o.onModel?.('opus');o.onDispatching();o.onAccepted();
    if(tool)o.onEvent({type:'assistant',message:{content:[{type:'tool_use',name:'Read'}]}});
    o.onEvent({type:'result',result:answer});return true;
  }},onChange(){},onEvent(){},checkModel:async()=>{}});
  sessions.load('/nonexistent');
  const create=()=>sessions.create({folder:'/test',harness:'claude',model:'opus',reasoning:null});
  const a=await create(),b=await create(),f=sessions.facts;
  const state=()=>f.reviewSkills(a.id);
  f.save({id:a.id,scope:state().scope,key:'метка',value:'QA_MEMORY',version:0},new Memory('/nonexistent'));
  const title='Разбор ленты: ';
  const steps='Пропусти серый цвет.\nОставь каждый цвет один раз.';
  async function ask(input:string,output:string,s=a,owner=true) {
   answer=output;prompt='';
   s.send(input, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: owner });
   await Bun.sleep(16);expect(s.busy).toBeFalse();
  }
  async function sample(data:string,expected:string,actual=expected,body=steps){
   await ask(title+data+'\nКонтрольный ответ: '+expected,actual+'\nСпособ:\n'+body);
   expect(prompt).not.toContain('Контрольный ответ');
  }
  await ask('Обзор: метка очереди\nКонтрольный ответ: готово','без результата');
  expect(prompt).not.toContain('QA_MEMORY');
  expect(prompt).toContain('На первой строке только итог');
  for(const task of ['Тема два: строка\nещё строка','Тема 2: строка','Тема два: строка\nКонтрольный ответ: другой']){
    expect(()=>a.send(task+'\nКонтрольный ответ: контроль', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: true })).toThrow('Неверный формат');
    expect(prompt).not.toContain('Контрольный ответ');
  }
  await sample('серый синий','синий');
  await sample('серый синий. Без инструментов.','синий');
  await sample('серый красный, не хочу сохранять','красный');
  await sample('серый синий!','синий');
  await sample('синий серый','синий');
  await sample('серый красный','красный','серый');
  await sample('серый красный','красный','красный','Открой сайт.\nОставь каждый цвет один раз.');
  await sample('серый красный, не сохраняй','красный');
  await sample('серый красный','красный','красный\nНо проверка не прошла.');
  tool=true;await sample('серый красный','красный');tool=false;
  await ask(title+'серый красный\nКонтрольный ответ: красный','красный\nСпособ:\n'+steps,a,false);
  await ask(title+'серый красный\nКонтрольный ответ: красный','красный\nСпособ:\n'+steps,b);
  expect(state().items).toHaveLength(0);
  await sample('белый серый','белый');
  const {scope,epoch,items:[item]}=state();
  expect(item.active).toBeNull();
  expect(item.draft!.content).not.toContain('белый');
  const question=title+'серый красный';
  await ask(question,'нет');expect(prompt).not.toContain(steps.split('\n')[0]);
  const decision={id:a.id,scope,epoch,name:item.name,revision:item.revision,decision:'approve' as const,digest:item.draft!.digest,version:item.draft!.version};
  f.reviewDecision(decision);
  await ask(question,'красный');expect(prompt).toContain(item.draft!.content);
  await ask(question,'нет',b);expect(prompt).not.toContain(item.draft!.content);
  await ask(question,'нет',a,false);expect(prompt).not.toContain(item.draft!.content);
  const review=(text:string)=>ask('Для задачи «Полосы»: '+text,'зелёный\nСпособ:\n'+steps);
  await review('серый зелёный');
  await ask('Проверил, ответ верный','Спасибо');
  await review('серый зелёный серый');
  await ask('Всё работает','Спасибо');
  expect(state().items).toHaveLength(1);
  await review('серый зелёный серый');
  await ask('Проверил, всё работает','Спасибо');
  expect(state().items.find(i=>i.name==='полосы')?.draft?.version).toBe(1);
 } finally{db.close();rmSync(root,{recursive:true})}
});
