import { sensitive } from './sensitive-text';
export const salutation = /^(?:(?:секретарь|secretary|пожалуйста)[,\s:—-]+)+/iu;
export const assignment = /^(?:запусти (?:в фоне|фоновую задачу|поиск)|(?:прочитай|покажи) (?:последний )?отч[её]т|попроси специалиста|поручи(?:те)?|делегируй(?:те)?|передай(?:те)? (?:секретарю|в чат|поручение)|дай поручение|поставь задачу|отправь (?:в чат|секретарю)|создай (?:задачу|поручение)|(?:уточни|дополни|отмени|останови) (?:задач[уи]|поручение)|(?:какой |проверь |покажи |сообщи |скажи )?(?:статус|результат|прогресс|отч[её]т)(?: по)? (?:задач[ие]|поручени[яю])|как там (?:задача|поручение))(?:[\s,.:;!?—-]|$)/iu;
export function declined(text:string) {
  return /(?:^|[,!.]\s*|\s+)не (?:надо (?:запускать|поручать)|запускай|передавай|поручай|создавай|делегируй|отправляй)(?:\s|[,.!]|$)/iu.test(text);
}

// An explicit, single information request can start a new Specialist. Never
// infer consent from a model's choice of tool or the default "start" action.
export function ordinaryAssignment(text:string) {
  const command=text.trim().normalize('NFKC').replace(salutation,'');
  if (incomplete(command) || sensitive(command) || declined(command) || /[\r\n]/u.test(command)) return false;
  const match=command.match(/^(?:поручи(?:те)?(?: специалисту)?|попроси специалиста|делегируй(?:те)?|запусти в фоне|создай (?:задачу|поручение)|поставь задачу|дай поручение)[ ,:—-]+(?:проверить|проверку|посчитать|рассчитать|вычислить|сравнить|сравнение|найти|найди|поиск|поискать|подобрать|объяснить|узнать|уточнить|изучить|исследовать|рассказать|разобраться|посмотреть|выяснить|проанализировать) +([а-яёa-z0-9 +*-]{2,160})[.!]?$/iu);
  if (!match) return false;
  const topic=match[1].trim();
  if (familiarQuery(topic)) return true;

  // Open names, closed request shapes. Never treat a free-form suffix as a second instruction.
  const history=topic.match(/^в истории (?:обсуждение (?:проекта|приложения) |по проекту |про проект |по приложению )(.+)$/iu);
  if (history) return namedSubject(history[1]);
  const comparison=topic.match(/^(?:совместимость )?([^ ]+) и ([^ ]+)$/iu);
  if (comparison) return /(?:сравн|совместимость)/iu.test(command) && namedSubject(comparison[1]) && namedSubject(comparison[2]);
  const project=topic.match(/^(?:(?:текущий )?(?:статус|состояние|прогресс) проекта|проект|по проекту|что с проектом) (.+)$/iu);
  if (project) return namedSubject(project[1]);
  const subject=topic.replace(/^(?:(?:текущий )?(?:статус|состояние|прогресс|версию|новости|документацию|обновления|плагины|поддержку|совместимость|информацию)(?: для| по| про| с| о)?|про|по|о|что с) +/iu,'');
  return namedSubject(subject);
}

function namedSubject(value:string) {
  // A name can be an unknown product or project, not an arbitrary sequence of commands.
  if (!/^(?:[a-z][a-z0-9-]{1,39}|[а-яё][а-яё0-9-]{1,39})$/iu.test(value)) return false;
  return !value.split('-').some(word=>!word ||
    /^(?:удал|сотри|перезагру|запусти|запуск|откро|купить|отправ|передай|покаж|оплат|платеж|платёж|код|данны|баз[ауые]|логин|токен|лекарств|рецепт|врач|зарплат|снилс|инн|sms|email|delete|send|run|execute|reboot)/iu.test(word) ||
    /^(?:вс[её]|нет|не|стоп|отмен|личн|приват|секрет|адрес|телефон|контакт|письм|почт|переписк|сообщени|чат|диалог|истори|браузер|памят|документ|файл|замет|календар|расписан|вложен|фото|камер|местополож|гео|координат|кошел|баланс|сч[её]т|банк|карт|ден[ье]|плат[её]|финанс|паспорт|медицин|мигрен|migraine|вич|спид|онколог|заболев|беремен|долг|задолж|кредит|ипотек|hiv|aids|health|debt|диагноз|анализы|здоров|болезн|аккаунт|доступ|прав[ао]|инструкц|подтвержд|задач|поручени|специалист|отч[её]т|mail|password|private|wallet|credentials|account|location|diagnos|history|messages)/iu.test(word));
}

function familiarQuery(topic:string) {
  const arithmetic=/^(?:сумм[ауые]|пример|разност[ьи]|произведение|квадрат|корень|чис(?:ел|ла|ло)|плюс|минус|умножить|разделить|на|из|ноль|один|одна|два|две|три|четыре|пять|шесть|семь|восемь|девять|десять|сто|[+*-]|[0-9]{1,3})$/iu;
  const publicInfo=/^(?:в|во|на|по|о|для|с|из|за|и|два|две|три|пять|[0-9]{1,2}|лучших|ближайших|популярных|главных|интересных|новости|новостей|прогноз|погод[ауы]|температур[ауы]|воздуха|сегодня|завтра|неделю|выходные|курс|валют|рубля|евро|доллара|парк(?:а|и|ов)?|музе(?:й|я|и|ев)|мест[а]?|город[ае]?|москв[аыеу]|красноярск[ае]?|петербург[ае]?|росси[ия]|мире|тариф(?:а|ы|ов)?|модел[ьи]|искусственного|интеллекта)$/iu;
  const words=topic.split(/ +/);
  if (words.every(word=>arithmetic.test(word))) return true;
  return words.every(word=>publicInfo.test(word)) && /новост|прогноз|погод|температур|курс|парк|музе|мест|тариф|модел/iu.test(topic);
}

export const handoffPrompt = ' Не учи командным словам. Если нет содержания задания, спроси «Что именно поручить?» и дождись продолжения. Не считай предыдущий вопрос разрешением. Скажи только «Передал» при подтверждённом старте со статусом running. Для queued скажи «В очереди», для delivery_uncertain — «Приём не подтверждён».';

const lead=/^(?:поручи(?:те)?(?: специалисту)?|делегируй(?:те)?|попроси(?: специалиста)?|поставь задачу|дай поручение|создай (?:задачу|поручение)|запусти в фоне)(?=$|[\s,.:;!?…—-])/iu;
const cleanup=(s:string)=>s.trim().replace(salutation,'').replace(/[\s,.:;!?…—-]+$/u,'');

export function incomplete(text:string) {
  const clean=cleanup(text);
  if (/^(?:пору(?:ч)?|делегиру|передай|поставь|создай|запусти|попроси|секретарь)$/iu.test(clean)) return true;
  if (!lead.test(clean)) return false;
  const body=clean.replace(lead,'').replace(/^[\s,.:;!?…—-]+/u,'');
  if (/^(?:задачу|поручение|специалист|специалисту|задание|вот|ну|пожалуйста|да|ладно|давай|а|э+|м+|это дело)$/iu.test(body)) return true;
  if (['проверить','посмотреть','узнать','найти','выяснить','рассказать','сравнить','специалисту'].some(word=>word.startsWith(body.toLowerCase()))) return true;
  return !body || /^(?:(?:проверить|найти|посмотреть|узнать|сравнить|выяснить|посчитать|уточнить|сделать|проверку|поиск|изучить|рассказать|объяснить|отправить|написать|открыть|показать|проанализировать) ?)?(?:(?:текущий )?(?:статус|состояние|прогресс|версию|поддержку|совместимость|информацию)(?: проекта| приложения)?|проект|приложение|в истории(?: обсуждение(?: приложения| проекта)?)?|по проекту|это|то|что|мне|там|его|ему|ей)?$/iu.test(body)
    || /(?:^| )(?:и|в|на|для|по|о|про|чтобы|как|с|из|к|от|или|плюс|минус|[+*])$/iu.test(body)
    || /(?:…|\.\.\.|-)$/u.test(text.trim());
}

// Per stream, one follow-up only. Previous speech can shape a question, never authorize a task.
export class VoiceRequest {
  private until=0;
  private prefix='';
  private hint='';
  reset(){ this.until=0; this.prefix=this.hint=''; }

  remember(raw:string) {
    this.reset();
    if (sensitive(raw) || assignment.test(cleanup(raw)) || declined(raw)) return;
    const topic=cleanup(raw).replace(/^(?:ты )?можешь /iu,'');
    if (ordinaryAssignment('Поручи '+topic)) this.hint='Уточните задание. Нужно '+topic+'?';
    else if (/^(?:посмотреть|узнать|проверить)[, ]+/iu.test(topic))
      this.hint='Что именно проверить по предыдущему вопросу?';
    if(this.hint) this.until=performance.now()+30000;
  }

  resolve(raw:string) {
    const valid=performance.now()<this.until;
    const hint=valid && this.hint;
    const prefix=valid && this.prefix;
    this.reset();
    let text=raw.trim().replace(/^(поручи(?:те)?|делегируй(?:те)?)[.,:!]\s*/iu,'$1 ').trim();
    if (prefix && /^(?:проекта|приложения|найти|проверить|узнать|сравнить|изучить|посчитать|выяснить|посмотреть) /iu.test(text) && ordinaryAssignment(prefix+' '+text)) text=prefix+' '+text;
    if (!incomplete(text)) return {text};
    const clean=cleanup(text);
    if (lead.test(clean)) {
      this.prefix=clean;
      this.until=performance.now()+12000;
    }
    return {text,question:hint || 'Что именно поручить?'};
  }
}
