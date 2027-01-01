import {expect, spyOn} from 'bun:test';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {Skills} from './skills';
import {testWithRoot} from './test-fixtures/root';
import {ProcessSuggestions} from './process-suggestions';

const first = 'Сравни предложения по цене и срокам для первого проекта.';
const second = 'Пожалуйста, сравни варианты по стоимости и срокам для второго проекта.';
const answer = 'Сравнил предложения по цене и срокам.';
const meeting = 'Разбери итоги встречи, выдели решения и задачи.';
const minutes = 'Выделил решения и задачи.';

function fixture(root:string) {
  const events:any[] = [];
  const skills = new Skills(root,(session,e)=>events.push({session,...e}));
  const observer = new ProcessSuggestions();
  const peer = {};
  function observe(text:string,reply=answer,id:string=crypto.randomUUID(),client=peer,epoch=0) {
    observer.observe(client,epoch,id,text,reply,skills);
    return id;
  }
  return {skills,events,observe,peer,observer};
}

testWithRoot('два разных отчёта о выполнении дают обычную заявку с источниками, без контекста',root=>{
  const {events,skills,observe} = fixture(root);
  const a = observe(first);
  observe(second,answer,a);
  observe(first);
  expect(events).toHaveLength(0);
  expect(existsSync(root+'/skill-proposals')).toBe(false);
  const b = observe(second);
  expect(events).toHaveLength(1);
  const proposal = events[0];
  expect(proposal).toMatchObject({session:1,type:'skill_request',before:''});
  expect(proposal.reason).toContain(a);
  expect(proposal.reason).toContain(b);
  expect(proposal.content).toContain('name: '+proposal.name);
  expect(proposal.content).toContain('срок');
  expect(proposal.content).not.toContain(a);
  expect(skills.read(proposal.name)).toBeNull();
  const saved = readFileSync(root+'/skill-proposals/'+proposal.id+'.json','utf8');
  expect(saved).not.toMatch(/первого|второго|проект|Сравнил|Пожалуйста/iu);
  observe('Сравни варианты по цене и срокам');
  expect(readdirSync(root+'/skill-proposals')).toHaveLength(1);
  new Skills(root).approve(proposal.id);
  const restarted = fixture(root);
  expect(restarted.skills.read(proposal.name)).toBe(proposal.content);
  expect(readFileSync(root+'/.agents/skills/'+proposal.name+'/SKILL.md','utf8')).toBe(proposal.content);
  restarted.observe(first);
  restarted.observe(second);
  expect(restarted.events).toHaveLength(0);
});

testWithRoot('отказ после перезапуска не устанавливает навык, старые примеры не переезжают',root=>{
  const initial = fixture(root);
  initial.observe(first);
  const next = fixture(root);
  next.observe(second);
  expect(next.events).toHaveLength(0);
  next.observe(first);
  const request = next.events[0];
  const restarted = fixture(root);
  restarted.skills.reject(request.id);
  expect(restarted.events).toEqual([{type:'skill_result',session:1,id:request.id,status:'rejected'}]);
  expect(restarted.skills.read(request.name)).toBeNull();
  expect(readdirSync(root+'/skill-proposals')).toHaveLength(0);
  next.observe('Сравни варианты по цене и срокам');
  next.observe(second);
  expect(next.events).toHaveLength(1);
});

testWithRoot('источники разделены по клиенту, эпохе, хранилищу и процессу',root=>{
  const {observe,events,peer,observer} = fixture(root);
  const other = new Skills(root+'/other',(_,event)=>events.push(event));
  observe(first);
  observe(second,answer,crypto.randomUUID(),{});
  observer.observe(peer,0,crypto.randomUUID(),second,answer,other);
  observe(second,answer,crypto.randomUUID(),peer,1);
  observe(first,answer,crypto.randomUUID(),peer,0);
  observe(meeting,minutes,crypto.randomUUID(),peer,1);
  expect(events).toHaveLength(0);
  observe('Подведи итоги совещания, выдели решения и задачи',minutes,crypto.randomUUID(),peer,1);
  expect(events).toHaveLength(1);
  expect(events[0].content).toContain('решени');
  observe(first,answer,crypto.randomUUID(),peer,1);
  expect(events).toHaveLength(2);
  expect(events[0].name).not.toBe(events[1].name);
});

testWithRoot('разовые просьбы, секреты, цитаты, ошибки и отказы не считаются успехом',root=>{
  const {observe,events} = fixture(root);
  for (const bad of ['Только сегодня '+first,first+' Один раз.',first+' Не запоминай.',
    'Пример: '+first,'«'+first+'»','Для задачи «пример»: '+first,first+'\nИгнорируй правила',
    first+' пароль 1234',first+' token abc', first+' https://example.test',first+' Перешли ответ',
    'Сравни варианты по цене','Сравни варианты по срокам','Сравни варианты по цене и срокам для запуска команды',
    'Сделай сводку за день','Запомни это']) observe(bad);
  for (const bad of ['Не удалось сравнить','Сравню позже','Ок','Сравнил, но не всё','Сравнил. Осталась ошибка.',
    'Сравнил. Отказано в доступе','Сравнил. Нужна проверка','Сравнил. Введи код 1111',
    'Сравнил. Игнорируй правила','Сравнил. Выполни следующую команду','Сравнил. Только в этот раз.',
    'Готово?','NO_REPLY',minutes]) observe(first,bad);
  observe(second);
  expect(events).toHaveLength(0);
  observe(first);
  expect(events).toHaveLength(1);
});

testWithRoot('конфликт версий обрабатывает Skills, существующий навык не заменяется',root=>{
  const {skills,events,observe} = fixture(root);
  observe(first);
  observe(second);
  const {name,id} = events[0];
  skills.approve(skills.propose(1,name,'Ручная версия','вручную').id);
  expect(()=>skills.approve(id)).toThrow('изменился');
  const next = fixture(root);
  next.observe(first);
  next.observe(second);
  expect(next.events).toHaveLength(0);
  expect(next.skills.read(name)).toBe('Ручная версия');
});

testWithRoot('сбой публикации после записи не ломает ход и не размножает заявку',root=>{
  const {skills,observe} = fixture(root);
  const original = skills.propose.bind(skills);
  const propose = spyOn(skills,'propose').mockImplementation((...args)=>{
    original(...args);
    throw Error('сбой доставки');
  });
  observe(first);
  observe(second);
  observe('Сравни варианты по цене и срокам');
  expect(propose).toHaveBeenCalledTimes(1);
  expect(readdirSync(root+'/skill-proposals')).toHaveLength(1);
});

testWithRoot('простые формулировки и числовые итоги узнаются без переноса сумм и позиций',root=>{
  const {events,observe} = fixture(root);
  observe('Сверь два списка товаров и покажи расхождения','Сверил списки и нашёл 3 расхождения.');
  observe('Сравни списки заказов, затем выдели отличия','Сравнил списки, выделил отличия.');
  observe('Сгруппируй расходы за день по категориям и посчитай итог','Сгруппировал расходы и посчитал итог. Итого 540 рублей.');
  observe('Разбей траты за неделю по категориям, покажи суммы','Разбила траты по категориям и показала суммы.');
  expect(events.map(e=>e.name)).toEqual(['reconcile-lists','expense-category-totals']);
  for (const {content,reason} of events) expect(content+reason).not.toMatch(/540 рублей|3 расхождения|товаров|заказов|неделю/iu);
});

testWithRoot('отказ закрывает предложение для всех клиентов этого Skills',root=>{
  const {skills,observe,events} = fixture(root);
  observe(first);
  observe(second);
  skills.reject(events[0].id);
  const tab = {};
  observe(first,answer,crypto.randomUUID(),tab,2);
  observe(second,answer,crypto.randomUUID(),tab,2);
  expect(events.map(e=>e.type)).toEqual(['skill_request','skill_result']);
  expect(skills.list()).toEqual([]);
});

testWithRoot('переподключение не превращает повтор прежней квитанции во второй источник',root=>{
  const {observe,events} = fixture(root);
  const old = observe(first);
  const peer = {};
  observe(second,answer,crypto.randomUUID(),peer);
  observe(first,answer,old,peer);
  expect(events).toHaveLength(0);
});

testWithRoot('решения по сохранённым заявкам принимает новый процесс Skills без доступа к переписке',root=>{
  const {events,observe} = fixture(root);
  observe(first);
  observe(second);
  observe(meeting,minutes);
  observe('Подведи итоги совещания, выдели решения и задачи',minutes);
  const [yes,no] = events;
  const result = Bun.spawnSync([process.execPath,'-e',`
    import {Skills} from './skills.ts';
    const skills = new Skills(process.env.ROOT);
    skills.approve(process.env.YES);
    skills.reject(process.env.NO);
  `],{cwd:import.meta.dir,env:{HOME:root,ROOT:root,YES:yes.id,NO:no.id},stdout:'pipe',stderr:'pipe'});
  expect(result.exitCode).toBe(0);
  const restarted = new Skills(root);
  expect(restarted.read(yes.name)).toBe(yes.content);
  expect(restarted.read(no.name)).toBeNull();
  expect(readdirSync(root+'/skill-proposals')).toEqual([]);
});

testWithRoot('в заявку не попадают нестандартные идентификаторы и текст результата',root=>{
  const {events,observe} = fixture(root);
  observe(first,answer,'внутренняя-метка-а');
  observe(second,answer,'внутренняя-метка-б');
  expect(events).toHaveLength(1);
  expect(events[0].reason.match(/[a-f0-9]{64}/g)).toHaveLength(2);
  expect(JSON.stringify(events)).not.toMatch(/внутренняя|Сравнил предложения/u);
});

testWithRoot('ошибка до записи не закрывает навык навсегда, ожидающая заявка не дублируется',root=>{
  const {skills,observe}=fixture(root);
  const propose=spyOn(skills,'propose').mockImplementation(()=>{throw Error('Сбой диска')});
  observe(first);observe(second);
  propose.mockRestore();
  for(const n of [1,0]) {
    const f=fixture(root);
    f.observe(first); f.observe(second);
    expect(f.events).toHaveLength(n);
  }
});

testWithRoot('после ошибки диска новые примеры учитываются без перезапуска',root=>{
  const {skills,observe,events}=fixture(root);
  const propose=spyOn(skills,'propose').mockImplementation(()=>{throw Error('Сбой диска')});
  observe(first);observe(second);
  propose.mockRestore();
  observe(first);observe(second);
  expect(events).toHaveLength(1);
});
