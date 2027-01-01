import {test,expect} from 'bun:test';
import {conversation} from './call-conversation';

async function read(text:string) {
  const spoken:string[]=[], events:any[]=[];
  const lifetime=new AbortController();
  const calls={requireActive:()=>({lifetime}),target:()=>({})};
  const sessions={get:()=>({send:(_t:string,_files:any,_a:boolean,_b:boolean,target:any)=>target.localReply(text)})};
  const ended=Promise.withResolvers<void>();
  const call=conversation(calls as any,sessions as any,{id:1,callId:'test',streamId:'stream'},e=>{
    events.push(e);
    if((e as any).kind==='secretaryEnd')ended.resolve();
  },async part=>{spoken.push(part);return Buffer.alloc(2400)});
  call.submit('Уточни, пожалуйста.');
  await ended.promise;
  call.close();
  expect(events.filter(e=>e.kind==='secretaryEnd')).toHaveLength(1);
  expect(new Set(events.map(e=>e.turnId)).size).toBe(1);
  return spoken;
}

test('В звонке Piper читает текст ответа без звёздочек и адресов ссылок',async()=>{
  expect(await read('**Развязка**\n\nЖёлтый маяк погас.\n\n**Финал**\n\nКоманда вернулась домой.')).toEqual([
    'Развязка. Жёлтый маяк погас. Финал. Команда вернулась домой.'
  ]);
  expect(await read('Открой [справку](https://example.invalid/a).')).toEqual(['Открой справку.']);
});

test('Длинный ответ начинается с полной фразы, без повторов и потери окончания',async()=>{
  const text='Сначала короткий ответ. '+('Дальше ещё одно предложение. '.repeat(19))+'Конец.';
  const chunks=await read(text);
  expect(chunks[0]).toBe('Сначала короткий ответ.');
  expect(chunks.every(x=>x.endsWith('.') && x.length<=320)).toBe(true);
  expect(chunks.join(' ')).toBe(text);
});

test('Озвучка не читает URL внутри кода и параметры адреса после скобки',async()=>{
  const text='См. `https://example.invalid/?token=test`, [сайт](https://example.invalid/(page)?token=test) и <https://example.invalid/?token=test>.\n```js\ntoken=test';
  expect((await read(text)).join(' ')).not.toContain('token');
});

test('Сбой второй части закрывает начатый звук один раз и сообщает об ошибке',async()=>{
  const events:string[]=[];
  const failed=Promise.withResolvers<void>();
  const calls={requireActive:()=>({lifetime:new AbortController()}),target:()=>({})};
  const sessions={get:()=>({send:(_t:string,_files:any,_a:boolean,_b:boolean,target:any)=>target.localReply('Начало. '+'Хвост. '.repeat(60))})};
  const link=conversation(calls as any,sessions as any,{id:1,callId:'c',streamId:'s'},(e:any)=>{
    events.push(e.kind);
    if(e.kind==='task')failed.resolve();
  },async part=>{
    if(part!=='Начало.')throw Error();
    return Buffer.alloc(2400);
  });
  link.submit('Уточни.');
  await failed.promise;
  link.close();
  expect(events).toEqual(['secretaryAudio','secretaryEnd','task']);
});

test('Отступ перед блоком кода не скрывает следующую часть ответа',async()=>{
  const text='Начало.\n  ````js\nне читать\n```\nпродолжение кода\n````\nКонец.';
  expect(await read(text)).toEqual(['Начало. код в чате Конец.']);
});

test('План в таблице читается целиком, включая последнюю строку',async()=>{
  const text='План на завтра.\n\n| Время | Задание |\n| --- | --- |\n| 08:00 | Разминка |\n| 09:00 | Бег |';
  expect((await read(text)).join(' ')).toBe('План на завтра. Время, Задание. 08:00, Разминка. 09:00, Бег.');
});

test('Номер пункта не задерживает первое законченное предложение плана',async()=>{
  const text='1. Бег 2.5 км. '+('2. Отдых 30 секунд. '.repeat(19))+'Заминка.';
  const chunks=await read(text);
  expect(chunks[0]).toBe('1. Бег 2.5 км.');
  expect(chunks.join(' ')).toBe(text);
});

test('Дата и номер первого пункта остаются с заданием в длинном плане',async()=>{
  const text='2026-12-30 1. Бег 2.5 км. '+('2. Отдых 30 секунд. '.repeat(19))+'Заминка.';
  const chunks=await read(text);
  expect(chunks[0]).toBe('2026-12-30 1. Бег 2.5 км.');
  expect(chunks.join(' ')).toBe(text);
});
