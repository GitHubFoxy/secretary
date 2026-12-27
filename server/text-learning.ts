import {safe} from './procedure-review';
import {summaryTask, summaryText} from './summary-text';
import type {TextVault} from './text-vault';

export type Example = {solution?:import('./review-learning').Solution;text:string; answer:string; at:number};
const summary = 'Сводка работ';

// The model's answer is evidence of completion, never the source of free-form instructions.
export function named(input:string) {
  const match = /^для задачи [«„"]([\p{L}][\p{L} -]{0,47})[»“"](?: (всегда|впредь))?:[ ]*(.+)$/iu.exec(input);
  if (!match) return;
  const name = match[1].trim().toLowerCase();
  if (!safe(match[1]) || name === summary.toLowerCase()) return;
  if (!match[2]) return {name};
  const text = match[3].trim();
  // Keep the entire instruction within a finite formatting vocabulary.
  const layout = /^(?:пиши|отвечай) (?:кратко|подробно|по пунктам|списком|таблицей|одним абзацем|одной строкой|без вводных фраз|на русском|на английском)[.!]?$/iu;
  const order = /^сначала (?:выводи|показывай|указывай) (?:итог|вывод|сроки|статус|риски|причину|результат|рекомендацию|даты|задачи)(?:, (?:потом|затем) (?:итог|вывод|сроки|статус|риски|причину|результат|рекомендацию|даты|задачи))?[.!]?$/iu;
  const grouping = /^(?:сортируй|группируй) по (?:дате|приоритету|статусу|номеру|проекту|сроку|времени|алфавиту)[.!]?$/iu;
  const literal = /^отвечай только словом «[а-яё]{1,20}»[.!]?$/iu;
  if (!safe(text) || ![layout,order,grouping,literal].some(pattern=>pattern.test(text))) return;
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
