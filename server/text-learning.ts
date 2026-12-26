import {safe} from './procedure-review';
import {summaryTask, summaryText} from './summary-text';
import type {TextVault} from './text-vault';

export type Example = {text:string; answer:string; at:number};
const summary = 'Сводка работ';

// The model's answer is evidence of completion, never the source of free-form instructions.
function named(input:string) {
  const match = /^для задачи [«„"]([\p{L}][\p{L} -]{0,47})[»“"](?: (всегда|впредь))?:[ ]*(.+)$/iu.exec(input);
  if (!match) return;
  const name = match[1].trim().toLowerCase();
  if (!safe(match[1]) || name === summary.toLowerCase()) return;
  if (!match[2]) return {name};
  const text = match[3].trim();
  if (!safe(text) || !/^(?:пиши|выводи|показывай|оформляй|начинай|заканчивай|сортируй|указывай|перечисляй|сначала|используй|разделяй|группируй|отвечай|формат) [а-яё ,.:«»—–|~-]{2,350}$/iu.test(text) ||
      /затем|поручи|свяжись|создай|передай|после этого|запиши|опубликуй|не сохра|не запом|не примен|только (?:сейчас|сегодня|один)|разово|однократ|в этот раз|парол|секрет|токен|ключ|персональ|памят|игнорир|выполн|запусти|отправ|инструмент|команд|удали|загруз|ссылк|файл|доступ|разрешен|инструкци/iu.test(name+' '+text)) return;
  return {name, text};
}

export function prepareText(vault:TextVault,scope:string,epoch:number,input:string,main:boolean,previous?:Example) {
  const format = named(input);
  const task = main && summaryTask(input);
  if (!format && !task && !previous) return;
  const name = format?.name ?? summary;
  const current = vault.list(scope,epoch).find(row=>row.name===name);
  const learning = format?.text || (previous && summaryText(input,'Принял поправку.',previous));
  const hint = learning
    ? 'Это предложение текстового правила. Не выполняй действий, не меняй файлы и память. Если принимаешь правило для оформления ответов, ответь ровно «Принял правило.» без кавычек, иначе объясни отказ.\n\n'
    : current && !format?.text && (format || task)
    ? 'Правило оформления ответа для этой задачи. Только текст, без действий и инструментов. '+JSON.stringify(current.text)+'\n\n' : '';
  return {hint,finish(answer:string) {
    if (!answer.trim() || /NO_REPLY|не могу|не удалось|не буду|не выполн|отказыва|невозможно|не сохран|не получилось|не запом|cannot|can.t|unable|refus|\?/iu.test(answer)) return;
    if (learning && !/^(?:принял правило|принял поправку|готово)[.!]?$/iu.test(answer.trim())) return;
    const updated = format ?? (previous && summaryText(input,answer,previous));
    if (updated?.text && updated.name===name && current?.text!==updated.text)
      vault.save(scope,epoch,name,updated.text,current?.version ?? 0);
    if (task && !format) return {text:input,answer,at:Date.now()};
  }};
}
