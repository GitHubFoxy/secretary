// Closed vocabulary outside owner-provided noun phrases. Unknown words,
// extra clauses, quotes and competing dates all defer to the normal chat.
const request = new Set(('а ну тогда теперь еще только лучше ой точнее вернее поправка уточняю наоборот '+
  'я мне меня у мой моя мое мои мою моего моих моей моем по про для на за в во из насчет там же '+
  'что как какой какая какие какое какую каким какого будет будут был была было были есть '+
  'запланировано запланированы запланирована запланирован стоит стоят запланированное намечено намечена намечены '+
  'покажи скажи подскажи расскажи выведи узнать хочу можно пожалуйста давай посмотри '+
  'слушай привет пожалуйста скажите подскажите покажите расскажите прочитай озвучь назови перечисли '+
  'хотел хотела бы можешь можете показать сказать подсказать посмотреть рассказать увидеть услышать '+
  'интересует интересуют нас насчет ли выглядит выглядят '+
  'записано записана записаны указано указана указаны намечены назначена назначено назначены '+
  'полный полная полное весь вся все целиком ровно именно конкретно так и опять снова '+
  'ждет ожидает предусмотрено полностью целиком подробно').split(' '));
const provenance = new Set('откуда источник источники источника ссылку ссылка основании источнику первоисточник первоисточника основано основан сверялся сверялась опирался опиралась'.split(' '));
const reference = new Set(('быстрого локального быстром локальном ответе быстрый локальный ты это этом эти этого такой так тебя данные информация информацию сведения '+
  'взял взяла взято взяты взялась узнал узнала знаешь ответ ответа последних последнего последний предыдущего предыдущий '+
  'которому чему чем взялся здесь тут твой твоего твоих твои этой с взялись получила получил '+
  'получены узнали берешь взялось укажи укажешь назовешь информации сведений данных').split(' '));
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

export function explicitSource(text:string) {
  return /(?:^| )(?:быстрого|локального) ответа(?: |$)/u.test(tokens(text).join(' ')) && sourceQuestion(text);
}

export function sourceQuestion(text:string) {
  const words = tokens(text);
  const refers = words.some(w=>reference.has(w) && !['ты','с','тут','здесь'].includes(w));
  if ((words.includes('ты') || words.includes('откуда')) && !refers && !words.includes('источник')) return false;
  if (words.some(w=>['я','мы','мои','мой','мою','моя','уже','будет','будут','озвучь','прочитай'].includes(w))) return false;
  return words.some(w=>provenance.has(w)) && words.every(w=>provenance.has(w)||request.has(w)||reference.has(w));
}

const ordinals = ('перв втор треть четверт пят шест седьм восьм девят десят одиннадцат двенадцат тринадцат четырнадцат пятнадцат шестнадцат семнадцат восемнадцат девятнадцат двадцат').split(' ');
const amounts = new Map('один два три четыре пять шесть семь восемь девять десять'.split(' ').map((word,i)=>[word,i+1]));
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
  const ordinal = ordinals.findIndex(stem=>stem==='треть' ? w==='третье'||w==='третьего' : w===stem+'ого'||w===stem+'ое')+1;
  if (ordinal && month) return {day:calendar(year,month,ordinal),count:2};
  const adjective = /^(вчерашн|сегодняшн|завтрашн|послезавтрашн)(?:ий|его|яя|ее|ие|юю|ей|ем|их|ему|им)$/u.exec(w);
  if (adjective) return {day:shift(today,['вчерашн','сегодняшн','завтрашн','послезавтрашн'].indexOf(adjective[1])-1),count:1};
  if (['неделю','день'].includes(w) && words[i+1]==='назад')
    return {day:shift(today,w==='неделю'?-7:-1),count:2};
  if ((w==='две'||w==='2') && words[i+1]==='недели' && words[i+2]==='назад')
    return {day:shift(today,-14),count:3};
  if (/^\d{1,2}$/.test(w) && month) {
    const explicit = /^\d{4}$/.test(words[i+2]);
    return {day:calendar(explicit ? +words[i+2] : year,month,+w),count:explicit?3:2};
  }
  if (w==='через') {
    if (['две','2'].includes(words[i+1]) && words[i+2]==='недели') return {day:shift(today,14),count:3};
    const n = amounts.get(words[i+1]) ?? Number(words[i+1]);
    if (['день','неделю'].includes(words[i+1])) return {day:shift(today,words[i+1]==='день'?1:7),count:2};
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

const followUp = new Set(('а и на за в во ну тогда теперь еще ой лучше точнее вернее давай '+
  'имел имела имелось виду пожалуйста ровно поправка уточняю покажи скажи что было будет там же').split(' '));

export function queryDay(text:string,labels:string[],today:string,context:boolean,previousDay?:string) {
  const words = tokens(text);
  // A self-correction can replace the date. A negated request cannot.
  if (context && words[0]==='нет' && ['давай','я','точнее','лучше'].includes(words[1])) words.shift();
  if (context && words[0]==='я' && ['имел','имела'].includes(words[1]) && words[2]==='в' && words[3]==='виду')
    words.splice(0,4);
  const retrospective = words[0]==='напомни' && ['какая','какое','какие','какой','что'].includes(words[1]) && words.some(w=>['была','были','было','был'].includes(w));
  if (retrospective) words.shift();
  if (!words.length || words.some(w=>['не','ни','без','кроме','или','если','нет'].includes(w))) return;
  const phrases = labels.map(tokens).sort((a,b)=>b.length-a.length);
  let topic=false, day:string|undefined,relative=false;
  const rest:string[]=[];
  for (let i=0;i<words.length;) {
    if (previousDay && ['этот','тот'].includes(words[i]) && words[i+1+(words[i+1]==='же'?1:0)]==='день') {
      if (day) return;
      day=previousDay;
      relative=true;
      i+=words[i+1]==='же'?3:2;
      continue;
    }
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
    rest.push(word);
    if (!request.has(word) && !(context && ['имел','имела','имелось','виду'].includes(word))) return;
  }
  if (rest.includes('и') && rest.indexOf('и')>1) return;
  if (!topic && (!context || rest.some(w=>!followUp.has(w)))) return;
  if (!topic && rest.includes('что') && !rest.some(w=>w==='было'||w==='будет')) return;
  if (day && (!retrospective || day<today)) return {day,topic,relative};
}
