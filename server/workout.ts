import {closeSync,constants,fstatSync,openSync,readFileSync,realpathSync} from 'node:fs';
import {basename,join} from 'node:path';
import type {LiveChat} from './live-chat';

export type Workout = { lookup:()=>string; read?:(text:string,signal:AbortSignal)=>Promise<Buffer> };
export const unavailable='Сейчас не могу проверить план тренировок.';
const missing='В плане нет записи о тренировке на завтра.';
const questions=['какая у меня завтра тренировка','какая завтра у меня тренировка',
  'какая у меня тренировка завтра','что у меня завтра за тренировка','какая завтра тренировка'];

const corrections=questions.map(question=>'нет '+question);
const sources=['откуда ты это знаешь','откуда ты знаешь','откуда эта информация','откуда данные',
  'откуда ты это взял','где ты это посмотрел','откуда ты знаешь это'];

// One stream, one short-lived reference. Never put the plan in provider history.
export class WorkoutDialogue {
  private until=0;
  private explanation='';

  intent(text:string) {
    const clean=text.toLowerCase().trim().replace(/[,\s]+/gu,' ')
      .replace(/^(?:(?:секретарь|подскажи|скажи|а) )+/u,'').replace(/[?!.…]+$/u,'').trim();
    const recent=Date.now()<this.until;
    if(recent && ['а','секретарь','подскажи','скажи'].some(word=>word.startsWith(clean))) return 'partial';
    if(!clean) return;
    if(questions.includes(clean) || corrections.includes(clean)) return 'plan';
    if(recent && sources.includes(clean)) return 'source';
    if([questions,corrections,...(recent?[sources]:[])].some(group=>group.some(q=>q.startsWith(clean)))) return 'partial';
  }

  reset() { this.until=0; }

  answer(text:string,workout:Workout) {
    const intent=this.intent(text);
    this.reset();
    if(intent==='source') return this.explanation;
    if(intent!=='plan') return;
    const answer=workout.lookup();
    this.explanation=answer===unavailable ? unavailable : answer===missing
      ? 'В плане тренировок на неделю нет записи на завтра.'
      : 'Я посмотрел план тренировок на неделю. Разовые изменения там могут быть не указаны.';
    this.until=Date.now()+60000;
    return answer;
  }
}

function file(path:string,config=false) {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=fstatSync(fd);
    if(!stat.isFile() || stat.uid!==process.getuid?.() || stat.nlink!==1 || stat.size>262144 ||
      (stat.mode & (config?0o077:0o022))) throw Error();
    return readFileSync(fd,'utf8');
  } finally { closeSync(fd); }
}

// The binding is local to this Host. Neither the transcript nor a model supplies a path.
export function tomorrow(threads:ReturnType<LiveChat['threads']>,now:Date,binding:string) {
  try {
    const {mentor,folder,file:name,timeZone}=JSON.parse(file(binding,true));
    if(!threads.some(t=>t.id===mentor && !t.live && !t.node && t.name==='Mentor' && t.folder===folder) ||
      !Number.isSafeInteger(mentor) || mentor<=1 || !timeZone || realpathSync(folder)!==folder ||
      basename(name)!==name || !name.endsWith('.md')) return unavailable;
    const weekday=new Intl.DateTimeFormat('en-US',{timeZone,weekday:'short'}).format(now);
    const day=['пн','вт','ср','чт','пт','сб','вс'][['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(weekday)];
    const lines=file(join(folder,name)).split(/\r?\n/).map(x=>x.trim());
    const headers=lines.flatMap((x,i)=>/^\|\s*День\s*\|\s*Тренировка\s*\|$/iu.test(x)?[i]:[]);
    if(headers.length!==1 || !/^\|\s*:?-+:?\s*\|\s*:?-+:?\s*\|$/.test(lines[headers[0]+1])) return unavailable;
    const rows=new Map<string,string>();
    for(const line of lines.slice(headers[0]+2)) {
      if(!line.startsWith('|')) break;
      const match=line.match(/^\|\s*(?:\*\*)?(пн|вт|ср|чт|пт|сб|вс)(?:\*\*)?\s*\|([^|]*)\|$/iu);
      if(!match || rows.has(match[1].toLowerCase())) return unavailable;
      rows.set(match[1].toLowerCase(),match[2].trim());
    }
    const value=rows.get(day);
    if(!value || /^[-—–]$/.test(value)) return missing;
    if(!/^[\p{L}\d][\p{L}\d .,():+—–-]{0,135}$/u.test(value)) return unavailable;
    return 'Завтра по плану — '+value[0].toLowerCase()+value.slice(1).replace(/\.$/,'')+'.';
  } catch { return unavailable; }
}
