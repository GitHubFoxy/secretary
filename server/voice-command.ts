import { sensitive } from './voice-context';
export const salutation = /^(?:(?:секретарь|secretary|пожалуйста)[,\s:—-]+)+/iu;
export const assignment = /^(?:запусти (?:в фоне|фоновую задачу|поиск)|(?:прочитай|покажи) (?:последний )?отч[её]т|попроси специалиста|поручи(?:те)?|делегируй(?:те)?|передай(?:те)? (?:секретарю|в чат|поручение)|дай поручение|поставь задачу|отправь (?:в чат|секретарю)|создай (?:задачу|поручение)|(?:уточни|дополни|отмени|останови) (?:задач[уи]|поручение)|(?:какой |проверь |покажи |сообщи |скажи )?(?:статус|результат|прогресс|отч[её]т)(?: по)? (?:задач[ие]|поручени[яю])|как там (?:задача|поручение))(?:[\s,.:;!?—-]|$)/iu;
export function declined(text:string) {
  return /(?:^|[,!.]\s*|\s+)не (?:надо (?:запускать|поручать)|запускай|передавай|поручай|создавай|делегируй|отправляй)(?:\s|[,.!]|$)/iu.test(text);
}

// An explicit, single information request can start a new Specialist. Never
// infer consent from a model's choice of tool or the default "start" action.
export function ordinaryAssignment(text:string) {
  const command=text.trim().normalize('NFKC').replace(salutation,'');
  if (sensitive(command) || declined(command) || /[\r\n]/u.test(command)) return false;
  const match=command.match(/^(?:поручи(?:те)?(?: специалисту)?|попроси специалиста|делегируй(?:те)?|запусти в фоне|создай (?:задачу|поручение)|поставь задачу|дай поручение)[ ,:—-]+(?:проверить|проверку|посчитать|рассчитать|вычислить|сравнить|сравнение|найти|найди|поиск|поискать|подобрать|объяснить|узнать|уточнить|изучить|исследовать|рассказать|разобраться|посмотреть|выяснить|проанализировать) +([а-яёa-z0-9 +*-]{2,160})[.!]?$/iu);
  if (!match) return false;
  const topic=match[1].trim();
  if (familiarQuery(topic)) return true;

  // Open names, closed request shapes. Never treat a free-form suffix as a second instruction.
  const history=topic.match(/^в истории (?:обсуждение проекта |по проекту |про проект |по приложению |обсуждение (?=[a-z]))(.+)$/iu);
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
