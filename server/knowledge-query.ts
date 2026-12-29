// Closed vocabulary outside owner-provided noun phrases. Unknown words,
// extra clauses, quotes and competing dates all defer to the normal chat.
const request = new Set(('а ну тогда теперь еще только лучше ой точнее вернее поправка уточняю наоборот '+
  'я мне меня у мой моя мое мои мою моего моих моей моем по про для на за в во из насчет там же '+
  'что как какой какая какие какое какую каким какого будет будут был была было были есть '+
  'запланировано запланированы запланирована запланирован стоит стоят запланированное намечено намечена намечены '+
  'покажи скажи подскажи расскажи выведи узнать хочу можно пожалуйста давай посмотри '+
  'ждет ожидает предусмотрено полностью целиком подробно').split(' '));
const provenance = new Set('откуда источник источники источника ссылку ссылка основании'.split(' '));
const reference = new Set('ты это этом эти этого такой так тебя данные информация информацию сведения взял взяла взято взяты взялась узнал узнала знаешь ответ ответа последних последний предыдущего предыдущий которому чему чем взялся здесь тут'.split(' '));
const offsets = new Map([['позавчера',-2],['вчера',-1],['сегодня',0],['завтра',1],['послезавтра',2]]);
const months = 'января февраля марта апреля мая июня июля августа сентября октября ноября декабря'.split(' ');
const weekdays = ['понедельник','вторник','среда','четверг','пятница','суббота','воскресенье'];

export function localDay(zone:string,now:number) {
  return new Intl.DateTimeFormat('sv-SE',{timeZone:zone}).format(now);
}
export function shift(day:string,offset:number) {
  const d = new Date(day+'T00:00:00Z');
  d.setUTCDate(d.getUTCDate()+offset);
  return d.toISOString().slice(0,10);
}

function calendar(year:number,month:number,day:number) {
  const date = new Date(Date.UTC(year,month-1,day));
  if (date.getUTCFullYear()===year && date.getUTCMonth()===month-1 && date.getUTCDate()===day)
    return date.toISOString().slice(0,10);
}

// Match inflected forms of the supplied label, never a partial word.
function form(noun:string,word:string) {
  if (noun===word) return true;
  const ending = noun.match(/(?:ый|ой|ий|ая|ое|а|я|ы|и|ь|о|е)$/u)?.[0] ?? '';
  const stem = noun.slice(0,noun.length-ending.length);
  if (stem.length<3 || !word.startsWith(stem)) return false;
  const suffix = word.slice(stem.length);
  if (!suffix && ending==='а') return true;
  if (ending.length===2) return /^(?:ый|ий|ой|ого|его|ому|ему|ом|ем|ые|ие|ых|их|ую|ая|ым|им)$/u.test(suffix);
  return /^(?:а|у|е|ы|и|я|ю|ей|ой|ем|ом|ам|ах|ами|ов|ь|ям|ях|ями)$/u.test(suffix);
}

function tokens(text:string) {
  const plain = text.toLowerCase().replaceAll('ё','е').trim().replace(/[?!.]+$/u,'');
  if (!/^[а-я0-9 ,.-]+$/u.test(plain)) return [];
  return plain.split(/[, ]+/u);
}

export function sourceQuestion(text:string) {
  const words = tokens(text);
  if (words.includes('ты') && !words.some(w=>reference.has(w) && w!=='ты')) return false;
  return words.some(w=>provenance.has(w)) && words.every(w=>provenance.has(w)||request.has(w)||reference.has(w));
}

function dateAt(words:string[],i:number,today:string) {
  const w = words[i];
  const offset = offsets.get(w);
  if (offset!==undefined) return {day:shift(today,offset),count:1};
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(w);
  if (iso) return {day:calendar(+iso[1],+iso[2],+iso[3]),count:1};
  const dotted = /^(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?$/.exec(w);
  const year = +today.slice(0,4);
  if (dotted) return {day:calendar(+(dotted[3]??year),+dotted[2],+dotted[1]),count:1};
  const month = months.indexOf(words[i+1])+1;
  if (/^\d{1,2}$/.test(w) && month) {
    const explicit = /^\d{4}$/.test(words[i+2]);
    return {day:calendar(explicit ? +words[i+2] : year,month,+w),count:explicit?3:2};
  }
  if (w==='через') {
    const n = new Map([['день',1],['два',2],['три',3],['четыре',4],['пять',5],['неделю',7]]).get(words[i+1]) ?? Number(words[i+1]);
    if (['день','неделю'].includes(words[i+1])) return {day:shift(today,n),count:2};
    if (Number.isInteger(n) && n>0 && n<=31 && ['дня','дней','день'].includes(words[i+2])) return {day:shift(today,n),count:3};
  }
  const week = /^(прошл|следующ|ближайш|эт)(ый|ий|ую|ом|ем|ой|ей|у|от|о|ее|ое)$/.exec(w);
  const target = week ? words[i+1] : w;
  const dow = target ? weekdays.findIndex(d=>form(d,target)) : -1;
  if (dow>=0) {
    const index = (new Date(today).getUTCDay()+6)%7;
    const delta = dow-index;
    const offset = week?.[1]==='прошл' ? delta-7 : week?.[1]==='следующ' ? delta+7 :
      week?.[1]==='эт' ? delta : (delta+7)%7;
    return {day:shift(today,offset),count:week?2:1};
  }
}

export function queryDay(text:string,labels:string[],today:string,context:boolean) {
  const words = tokens(text);
  if (!words.length || words.some(w=>['не','ни','без','кроме','или','если','нет'].includes(w))) return;
  const phrases = labels.map(tokens).sort((a,b)=>b.length-a.length);
  let topic=false, day:string|undefined;
  for (let i=0;i<words.length;) {
    const date = dateAt(words,i,today);
    if (date) {
      if (day || !date.day) return;
      day=date.day;
      i+=date.count;
      continue;
    }
    const label = phrases.find(p=>p.length && p.every((noun,j)=>words[i+j] && form(noun,words[i+j])));
    if (label) {
      if (topic) return;
      topic=true;
      i+=label.length;
      continue;
    }
    const word = words[i++];
    if (!request.has(word) && !(context && ['имел','имела','имелось','виду'].includes(word))) return;
  }
  if (!topic && words.some(w=>['ждет','что','как','есть','будут','был','были'].includes(w))) return;
  if (day && (topic || context)) return {day,topic};
}
