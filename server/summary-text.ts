import { correction, Proposal, type Declaration } from './summary-proposal';

function normalized(text: string) {
  return text.toLowerCase().replaceAll('ё','е').trim();
}

function validDate(value: string) {
  const match = /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  // Date.parse normalizes some impossible days, e.g. February 30.
  return new Date(match[1]).toISOString().startsWith(match[1]);
}

function taskIds(text: string) {
  const [title,...rows] = text.trim().split(/\r?\n/);
  if (!rows.length || rows.length > 100 || !/^[а-яё ,.:!—–-]+$/iu.test(title)) return;
  const words = normalized(title).split(/[\s\p{P}]+/u).filter(Boolean);
  let reports = 0, completed = 0, periods = 0;
  for (const [i,word] of words.entries()) {
    if (['сводка','сводку','отчет','итоги'].includes(word)) reports++;
    else if (['выполненных','выполненного','завершенных','завершенным','закрытых'].includes(word)) completed++;
    else if (word === 'сегодня' || word === 'вчера' || (word === 'неделю' && words[i-1] === 'за')) periods++;
    else if (!['составь','подготовь','покажи','сделай','дай','по','за','задач','работ','дел','пожалуйста','список','списку','из'].includes(word)) return;
  }
  if (reports !== 1 || completed !== 1 || periods !== 1) return;

  const ids = new Set<string>();
  for (const row of rows) {
    const fields = row.split('|').map(s=>s.trim());
    const [id,status,start,end] = fields;
    if (fields.length !== 4 || !/^[a-zA-Z0-9-]{1,32}$/.test(id) || ids.has(id) ||
        !['готово','открыто'].includes(status) || !validDate(start) || (end !== '–' && !validDate(end))) return;
    ids.add(id);
  }
  return ids;
}

export function summaryTask(text: string): boolean {
  return !!taskIds(text);
}

function affirmative(answer: string) {
  const refusal = /(?:^|[^а-я])(?:не|нет доступа|отказ[а-я]*|отклон[а-я]*|отверг[а-я]*|запрещ[а-я]*|нет|ошибк[а-я]*|невозможно|уточните|уточни|запрещено|нельзя|отменено|неудача)(?![а-я])/u;
  return !!answer.trim() && !/[?？`]|NO_REPLY|\p{Cf}/iu.test(answer) && !refusal.test(normalized(answer));
}

function report(answer: string, ids: Set<string>) {
  const result = normalized(answer);
  const domain = /(?:^|[^а-я])(?:готово|готовые|выполнен[а-я]*|завершен[а-я]*|закрыт[а-я]*|сводк[аи]|работ[а-я]*|задач[а-я]*)(?![а-я])/u;
  const total = /(?:^|[^а-я])(?:всего|итого|выполнено|готово|завершено|закрыто)\s*[:—-]?\s*(?:\d+|ноль|нет)(?![а-я])/u;
  const hasId = answer.split(/[^a-zA-Z0-9-]+/).some(word=>ids.has(word));
  if (domain.test(result)) return hasId || total.test(result);
  return hasId && /(?:всего|итого)\s*[:—-]?\s*\d+\s*(?:$|[.,!])/u.test(result);
}

function confirmed(answer: string, ids: Set<string>, rule: Declaration) {
  const result = normalized(answer);
  if (/по (?:дате|времени) создания|(?:^|\s)ли(?![а-я])/.test(result)) return false;
  if (rule.missing === 'separate' ? /без даты.{0,30}уточн/.test(result) : /без даты.{0,30}отдельно/.test(result)) return false;
  const byTime = result.includes('по времени завершения');
  if (rule.order === 'by_id' ? byTime : !byTime && result.includes('по номеру')) return false;
  const ack = /^(?:понял|принял|учту|учел|исправил|пересчитал|согласен|буду учитывать|буду считать)(?![а-я])/u;
  const brief = /^(?:понял|принял|учту|учел|исправил|пересчитал|согласен)(?: поправку| правило)?[.!]*$/u;
  return brief.test(result) || report(answer,ids) ||
    (ack.test(result) && /сводк|завершени|готовые работы/.test(result));
}

function instruction(rule: Declaration) {
  const missing = rule.missing === 'ask'
    ? 'Если дата завершения пропущена, уточни её до составления сводки.'
    : 'Работы без даты завершения покажи отдельно и исключи из итога.';
  const order = rule.order === 'by_id' ? 'по номеру' : 'по времени завершения, затем по номеру';
  const check = rule.check === 'count' ? 'количество' : 'номера и количество';
  return [
    'Для сводки по списку работ учитывай только готовые работы по дате завершения за запрошенный период.',
    'Используй часовой пояс сервера, включай начало периода и исключай его конец. Неделю отсчитывай с понедельника.',
    missing, 'Сортируй '+order+'.', 'Сверь и укажи '+check+'.',
  ].join(' ');
}

// The caller supplies consecutive successful owner turns. Neither the answer nor
// the list can supply a parameter or become part of the stored instruction.
export function summaryText(text: string, answer: string, previous?: {text:string; answer:string}):
    {name:string; text:string} | undefined {
  if (!previous || text.includes('?') || !correction(text)) return;
  const ids = taskIds(previous.text);
  if (!ids || !affirmative(previous.answer) || !report(previous.answer,ids) || !affirmative(answer)) return;
  const rule: Declaration = {
    v:1, basis:'completed_at', state:'done_only',
    missing:/уточняй/iu.test(text) ? 'ask' : 'separate',
    order:/времени/iu.test(text) ? 'by_completion' : 'by_id',
    check:/номера/iu.test(text) ? 'count_and_ids' : 'count',
  };
  // Proposal checks every phrase, including omissions, conflicts and extra words.
  try { new Proposal(text).submit({auto:rule}); }
  catch { return; }
  if (!confirmed(answer,ids,rule)) return;
  return {name:'Сводка работ',text:instruction(rule)};
}
