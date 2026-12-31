import { sensitive } from './voice-context';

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
  const fact=/^(?:я )?(живу в|работаю в|работаю как|говорю на|предпочитаю|люблю|не люблю) ([\p{L}-]+(?: [\p{L}-]+){0,4})$/u.exec(normal);
  if (!fact || /(?:^| )(?:не|делай|запомни|продолжай|начни|прекрати|скачай|запусти|запускай|ответь|скрой|замени|пожалуйста|должна|нельзя|требуется|раз|старайся|можно|будешь|буду|мне|мои|тебе|ты|тебя|мой|твой|этого|меня|сегодняшн\p{L}*|случае|ситуации|вчера|временно|иногда|потом|однажды)(?: |$)/u.test(fact[2]) || /(?:^| )(?:так|это|там|тут|здесь|как|то|что|когда|где|этом|этот|этой|эту|его|её|их|поэтому|затем|и|давай|надо|нужно|должен|всегда|никогда|дайте|выдай|сделай)(?: |$)/u.test(fact[2])) return;
  const key=({'живу в':'Место жительства','работаю в':'Место работы','работаю как':'Профессия','говорю на':'Язык общения'} as Record<string,string>)[fact[1]];
  // A new preference need not replace a different preference. Only use
  // a stable subject for a known single-valued property.
  return {key,value:'Я '+fact[1]+' '+fact[2],repeat:false};
}

export function sameFact(a:string,b:string) {
  function canonical(text:string) {
    return (preference(text)?.value ?? text).normalize('NFC').trim().toLowerCase().replaceAll('ё','е').replace(/[.!]$/u,'');
  }
  return canonical(a)===canonical(b);
}
