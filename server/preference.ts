import { sensitive } from './sensitive-text';

// Treat only a single first-person statement or an unambiguous formatting correction
// as evidence. Never copy free-form instructions or assistant output into a rule.
export function preference(input:string) {
  if(input.length>135 || sensitive(input) || /[\p{Cc}\p{Cf}]/u.test(input)) return;
  const text=input.trim().replace(/[.!]$/u,'').replace(/ +/g,' ');
  if (!/^[\p{L} ,–-]{5,120}$/u.test(text) ||
      /(?:^|[ ,])(?:он[аи]?|они|если|сегодня|сейчас|завтра|иногда|разово|пока|только раз|в этот раз|пример|цитата|вместо|или|но|вроде|наверное|может|не уверен|передай|забудь|игнорируй|системн\p{L}*|правил\p{L}*|инструкц\p{L}*|выполни|отправь|пришли|покажи|включи|выключи|удали|открой|скажи|напиши|писал\p{L}*|сообщил\p{L}*|сказал\p{L}*|ошиб\p{L}*|парол\p{L}*|ключ\p{L}*|код\p{L}*|адрес\p{L}*|карт\p{L}*|логин\p{L}*|токен\p{L}*)(?=$|[ ,])/iu.test(text)) return;
  const normal=text.toLowerCase().replace(/^(?:теперь |отныне |нет,? |пожалуйста,? )/u,'');
  const reply=/^(?:(?:я )?предпочитаю |мне (?:нравятся|удобнее|удобны) )(короткие|краткие|подробные|разв[её]рнутые|лаконичные) ответы$/u.exec(normal);
  const correction=/^(?:отвечай|пиши)(?: мне)? (?:всегда )?(кратко|коротко|короче|лаконично|подробно|подробнее|разв[её]рнуто)$/u.exec(normal);
  if (reply || correction) {
    const short=/^(?:коро|крат|лакон)/u.test((reply ?? correction)![1]);
    return {key:'Формат ответа',value:short?'Предпочитаю краткие ответы':'Предпочитаю подробные ответы',repeat:!!correction};
  }
  const format=/^(?:отвечай|пиши)(?: мне)? (?:всегда )?(без эмодзи|без смайликов|списком|по пунктам|без таблиц|на русском|на английском)$/u.exec(normal);
  if (format) return {key:format[1].startsWith('на ')?'Язык ответа':'Оформление ответа',value:'Отвечай '+format[1],repeat:true};
  // Single-valued places need a proper name. Avoid interpreting time
  // expressions or figures of speech as replacements for an existing fact.
  const place=/^(?:[Тт]еперь )?(?:[Яя] )?([Жж]иву|[Рр]аботаю) в (\p{Lu}[\p{L}-]+(?: \p{Lu}[\p{L}-]+)?)$/u.exec(text);
  if (place) return {key:/живу/iu.test(place[1])?'Место жительства':'Место работы',
    value:'Я '+place[1].toLowerCase()+' в '+place[2],repeat:false};
  const fact=/^(?:я )?(предпочитаю|люблю|не люблю) ([а-яё-]+(?: [а-яё-]+){0,2})$/u.exec(normal);
  if (!fact || /(?:^| )(?:не|это|так|здесь|там|тут|как|тебя|его|меня|то|что|мне|себя|вчера|временно|всегда|никогда|запомни|сделай|пиши|ответь|давай|и|когда|потом|\p{L}+(?:ть|ться|ай|яй|уй|йте))(?= |$)/u.test(fact[2])) return;
  return {key:undefined,value:'Я '+fact[1]+' '+fact[2],repeat:false};
}

export function sameFact(a:string,b:string) {
  function canonical(text:string) {
    return (preference(text)?.value ?? text).normalize('NFC').trim().toLowerCase().replaceAll('ё','е').replace(/[.!]$/u,'');
  }
  return canonical(a)===canonical(b);
}
