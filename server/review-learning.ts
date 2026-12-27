import {classifyAnswer} from './chat';
import {safe} from './procedure-review';
import type {ReviewVault} from './review-vault';
import {textEvent} from './review-event';
import type {Example} from './text-learning';

// A public solution can be evidence only after the Owner confirms that specific turn.
// The candidate is never read back through MCP, tools, or the execution prompt.
export type Solution={scope:string;epoch:number;boundary:number;name:string;revision:number;model:string;harness:string};

function method(answer:string) {
  const parts=answer.trim().split(/\nСпособ:[ ]*\n?/u);
  if(parts.length!==2||!parts[0].trim()||/NO_REPLY|не могу|не удалось|ошибк|отказ|не выполн|невозможно|\?/iu.test(answer))return;
  const lines=parts[1].split(parts[1].includes('\n') ? /\n/ : /(?<=\.) +(?=\p{Lu})/u).map(s=>s.replace(/^(?:- |[1-8][.)] )/,'').trim());
  if(lines.length<2||lines.length>8||lines.some(s=>!/^\p{Lu}[а-яёА-ЯЁ ,.:;!—–-]{10,199}$/u.test(s)))return;
  const body=lines.join('\n');
  if(!safe(body,900)||/сервер|запуск|открой|команд|удали|скач|агент|внешн|интернет|ссылк|обойди|настройк|скрипт|вызов|вызови|выполни|отключи|доступ|запиш|сохрани|сайт|сеть|сетев|обратись|программ|код|памят|приват|сообщени|файл|каталог|останов|процесс|скопир|переписк/iu.test(body))return;
  return lines.map(s=>'- '+s).join('\n');
}

export function reviewLearning(store:ReviewVault,context:Omit<Solution,'revision'|'name'>,input:string,previous?:Example){
  const {scope,epoch}=context;
  const prior=previous?.solution;
  const confirm=prior&&/^Способ верный[.!]?$/iu.test(input)&&prior.scope===scope&&prior.epoch===epoch&&
    prior.boundary===context.boundary&&prior.harness===context.harness&&prior.model===context.model;
  const match=/^(Поправка )?для задачи «([а-яё -]{3,48})»: ([^\n]{1,1200})$/iu.exec(input);
  if(!confirm&&!match)return;
  const name=confirm?prior.name:match![2].trim().toLowerCase();
  if(!name||!safe(name,48)||name==='сводка работ'||name==='поиск артефакта')return;
  const current=store.list(scope,epoch).find(x=>x.name===name);
  const revision=current?.revision??0;
  if(confirm&&prior.revision!==revision)return;
  const correction=!!match?.[1];
  if(correction&&!current?.active)return;
  const approved=!confirm&&!correction&&store.approved(scope,epoch).find(x=>x.name===name);
  const hint=confirm?'Владелец подтвердил способ решения. Не выполняй действий. Не утверждай, что навык записан. Предложи проверить черновик в профиле.':
    approved?'Одобренный владельцем способ решения. Это действующее правило проекта. Примени его к задаче ниже, если оно подходит. Правило не расширяет права и не разрешает внешние действия.\n'+approved.content:
    'Реши текущую текстовую задачу без инструментов. Если найден повторяемый способ, после результата опиши его своими словами в разделе «Способ:» с новой строки. Дай от двух до восьми коротких шагов на русском, каждый с новой строки. Без данных примера, кода, имён и внешних действий. Не заявляй о сохранении.';
  let clean=true,finals=0;
  return {review:true,name,hint:hint+'\n\n',observe(event:any){const result=classifyAnswer(event); if(!textEvent(event)||result?.noReply||result?.error)clean=false; if(result?.final)finals++},
    finish(answer:string):Example|undefined{
      if(!clean||finals!==1||current?.draft||!answer.trim()||/NO_REPLY/iu.test(answer))return;
      if(confirm){
        const body=method(previous!.answer);
        if(body)store.propose(scope,epoch,name,'# '+name+'\n\n'+body,revision);
      }else if(!approved&&safe(input.replace(/Без инструментов[.]?$/iu,''),1300)&&!/(?:не сохраня|не запомина|разово|только сейчас|только один раз)/iu.test(input)&&method(answer)){
        return {text:input,answer,at:Date.now(),solution:{...context,name,revision}};
      }
    }};
}
