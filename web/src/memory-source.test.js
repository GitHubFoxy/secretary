import {test, expect} from 'bun:test';
import {memorySource} from './memory-source.js';

const user = {kind:'user',cursor:1,text:'Не ставить встречи до 10 утра',clientMessageId:'direct',images:[]};
const answer = {kind:'agent',cursor:2,text:'Предложил время встречи'};

test('источник памяти — текст сохранённой прямой реплики или финального ответа', () => {
  expect(memorySource(user)).toBe(true);
  expect(memorySource(answer)).toBe(true);
  for (const change of [{clientMessageId:null},{cursor:undefined},{text:'  '},{report:{id:3}},
    {reportText:'Отчёт'},{images:[{}]},{files:[{}]},{text:'[Голосовое 0:05] Привет'}]) {
    expect(memorySource({...user,...change})).toBe(false);
  }
});

test('без служебных сообщений, отчётов, вложений, звонков и промежуточного текста', () => {
  for (const kind of ['report','progress','agent_preview','error','steps','switch','preparing','cancelled','uncertain','voice']) {
    expect(memorySource({...user,kind})).toBe(false);
  }
  for (const change of [{cursor:0},{progress:true},{preview:{}},{files:[{}]},{callId:'call'},
    {voice:true},{system:true},{service:true},{hidden:true},{delegationIntro:true}]) {
    expect(memorySource({...answer,...change})).toBe(false);
  }
});
