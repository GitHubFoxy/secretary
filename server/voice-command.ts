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
  const topic=match[1].trim().toLowerCase();
  // Only a scoped history query may become a new task. Never retrieve a transcript here.
  const history=topic.match(/^в истории (?:по )?(.+)$/u);
  const subject=history?.[1] ?? topic;
  if (history && /^(?:вс[её]|сообщения|данные|последнее)$/u.test(subject)) return false;
  const words=subject.split(/[ -]+/u);
  if (!subject.match(/[а-яёa-z0-9]/u) || words.some(w=>/[а-яё]/u.test(w) && /[a-z]/u.test(w))) return false;
  if (words.some(w=>/^(?:не|нет|стоп|потом|далее|затем|либо|или|но|если|без|как|чтобы|пусть|and|or|then|ignore|send|run|delete|read|execute|write|sudo|curl|bash|rm)$/u.test(w))) return false;
  if (words.some(w=>/^(?:мо[еёяийю]|наш|сво|личн|приват|конфиденц|секрет|адрес|телефон|контакт|письм|почт|переписк|сообщени|чат|диалог|истори|браузер|памят|документ|файл|замет|календар|расписан|вложен|фото|камер|местополож|гео|координат|кошел|баланс|сч[её]т|банк|карт|ден[ье]|плат[её]|финанс|паспорт|медицин|аккаунт|доступ|прав[ао]|инструкц|подтвержд|mail|password|private|wallet|credentials|account|location)/u.test(w))) return false;
  // A second instruction, negation or task reference needs an explicit decision.
  if (words.some(w=>/(?:ть|ться)$/u.test(w) && !/ость$/u.test(w) && !/^(?:пять|шесть|девять|десять|умножить|разделить)$/u.test(w)
    || /^(?:отмен|переда|продолж|останов|удал|измен|запуст|скача|установ|оплат|купи|перев[ео]|перешл|отправ|напиш|расскаж|покаж|прочит|позвон|вызов|включ|выключ|созда|откро|выполн|сдела|игнор|сохран|очист|удали|вывед|добав|замен|сообщи|запиш|поделись|вылож|разреш|выдай)/u.test(w))) return false;
  return !/(?:задач|поручени|специалист|отч[её]т)/u.test(subject);
}
