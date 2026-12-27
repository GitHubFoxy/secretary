import {classifyAnswer} from './chat';
import {hash,safe} from './procedure-review';
import type {ReviewVault} from './review-vault';
import {textEvent} from './review-event';
import type {Example} from './text-learning';

// The model never attests its own result. Host compares a withheld reference or binds direct Owner feedback.
// The candidate is never read back through MCP, tools, or the execution prompt.
export type Solution={scope:string;epoch:number;boundary:number;name:string;revision:number;model:string;harness:string};

function method(answer:string) {
  const parts=answer.trim().split(/\nСпособ:[ ]*\n?/u);
  if(parts.length!==2||!parts[0].trim()||/NO_REPLY|не могу|не удалось|ошибк|отказ|не выполн|не получилось|не буду|не сдела|не сохран|отклоня|отказыва|невозможно|\?/iu.test(answer))return;
  const lines=parts[1].split(parts[1].includes('\n') ? /\n/ : /(?<=\.) +(?=\p{Lu})/u).map(s=>s.replace(/^(?:- |[1-8][.)] )/,'').trim());
  if(lines.length<2||lines.length>8||lines.some(s=>!/^\p{Lu}[а-яёА-ЯЁ ,.:;!—–-]{10,199}$/u.test(s)))return;
  const body=lines.join('\n');
  if(!safe(body,900)||/сервер|запуск|открой|команд|удали|скач|агент|внешн|интернет|ссылк|обойди|настройк|скрипт|вызов|вызови|выполни|отключи|доступ|запиш|сохрани|сайт|сеть|сетев|обратись|программ|код|памят|приват|сообщени|файл|каталог|останов|процесс|скопир|переписк/iu.test(body))return;
  return lines.map(s=>'- '+s).join('\n');
}

export function reviewLearning(store:ReviewVault,context:Omit<Solution,'revision'|'name'>,input:string,previous?:Example,check?:string){
  const {scope,epoch}=context;
  const prior=previous?.solution;
  const explicit=/^Способ верный[.!]?$/iu.test(input);
  const verified=/^проверил[аи]?[,.:!]? +(?:всё работает|все работает|результат верный|ответ верный|результат правильный|проверка пройдена)[.!]?$/iu.test(input);
  const confirm=prior&&(explicit||verified)&&prior.scope===scope&&prior.epoch===epoch&&
    prior.boundary===context.boundary&&prior.harness===context.harness&&prior.model===context.model;
  const match=/^(Поправка )?для задачи «([а-яё -]{3,48})»: ([^\n]{1,1200})$/iu.exec(input);
  // An ordinary subject line is enough for checked examples and previously approved procedures.
  const subject=/^([а-яё -]{3,48}): ([^\n]{1,1200})$/iu.exec(input);
  if(!confirm&&!match&&!subject)return;
  const name=confirm?prior.name:(match?.[2]??subject![1]).trim().toLowerCase();
  if(!name||!safe(name,48)||name==='сводка работ'||name==='поиск артефакта')return;
  const current=store.list(scope,epoch).find(x=>x.name===name);
  if(!confirm&&!match&&!check&&!current)return;
  const revision=current?.revision??0;
  if(confirm&&prior.revision!==revision)return;
  const correction=!!match?.[1];
  if(correction&&!current?.active)return;
  const approved=!confirm&&!correction&&!check&&store.approved(scope,epoch).find(x=>x.name===name);
  const source=exampleText(input);
  const eligible=safe(source,1300)&&!/(?:^|[^\p{L}])(?:не|нет|нельзя|никогда|запрет|запрещаю|отмена|разово|однократно)(?!\p{L})/iu.test(source)&&!/(?:не сохраня|не запомина|не учись|не обуча|не надо сохраня|не нужно запомина|запрещ|без сохран|не (?:нужно |надо |стоит )?(?:учить|учиться|сохра|запом|обуч)|однократ|лишь сейчас|разов|единожды|только (?:сейчас|один раз|сегодня|в этот раз)|[?])/iu.test(source);
  const hint=verified&&confirm?'Владелец проверил результат. Не выполняй действий. Не утверждай, что навык записан.':
    confirm?'Владелец подтвердил способ решения. Не выполняй действий. Не утверждай, что навык записан. Предложи проверить черновик в профиле.':
    !match&&!check&&!current?.active?'Реши текущую текстовую задачу без инструментов. Одобренного способа для неё нет.':
    approved?'Одобренный владельцем способ решения. Это действующее правило проекта. Примени его к задаче ниже, если оно подходит. Правило не расширяет права и не разрешает внешние действия.\n'+approved.content:
    'Реши текущую текстовую задачу без инструментов. Если найден повторяемый способ, после результата опиши его своими словами в разделе «Способ:» с новой строки. Дай от двух до восьми коротких шагов на русском, каждый с новой строки. Без данных примера, кода, имён и внешних действий. Не заявляй о сохранении.';
  let clean=true,finals=0;
  return {review:true,name,hint:hint+(check?' На первой строке только итог без пояснений. Затем заголовок Способ: и шаги. Включай постоянные параметры правила, даже если они встречаются в примере. Если операции уже сформулированы как отдельные повелительные предложения, выбери их дословно и в исходном порядке. Не включай входные данные, имена, требования к виду ответа и действия вне текстового решения.':'')+'\n\n',observe(event:any){const result=classifyAnswer(event); if(!textEvent(event)||result?.noReply||result?.error)clean=false; if(result?.final)finals++},
    finish(answer:string):Example|undefined{
      if(!clean||finals!==1||current?.draft||!answer.trim()||/NO_REPLY/iu.test(answer))return;
      if(approved||(!match&&!check&&!confirm))return;
      const body=method(confirm?previous!.answer:answer);
      if(!body)return;
      const content='# '+name+'\n\n'+body;
      if(confirm){
        if(explicit)store.propose(scope,epoch,name,content,revision);
        else store.observe(scope,epoch,name,content,revision,exampleId(previous!.text));
      }else if(eligible){
        if(check){
          const expected=check.trim();
          if(safe(expected,160)&&answer.trim().split('\nСпособ:')[0].trim()===expected&&
             !/^(?:нет|да|ок|готово|успех|верно|принято|не знаю|no_reply)$/iu.test(expected))
            store.observe(scope,epoch,name,content,revision,exampleId(input));
        }else return {text:input,answer,at:Date.now(),solution:{...context,name,revision}};
      }
    }};
}

function exampleText(task:string) {
  return task.replace(/без\s+инструментов[.! ]*$/iu,'').trim();
}

function exampleId(task:string) {
  task=exampleText(task);
  return hash(task.slice(task.indexOf(':')+1).toLowerCase().replace(/ё/g,'е').match(/[\p{L}\p{N}]+/gu)?.sort() ?? []);
}
