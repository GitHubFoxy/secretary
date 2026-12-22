import { expect, test } from 'bun:test';
import { availableTools, fieldsFor, safeArgs, toolDecision } from './live-tools.js';

const string = {type:'string'};
const number = {type:'number'};
const schema = (name, properties = {}, required = []) => ({name, inputSchema:{properties, required}});
const send = schema('send', {id:number, message:string, immediate:{type:'boolean'}, folder:string}, ['message']);
const decide = (tool, values) => toolDecision(tool, fieldsFor(tool), values, [{id:7}]);

test('send требует точного совпадения треда и исключает прерывание', () => {
  for (const id of [undefined, 1, '7', 8]) expect(decide(send, {id, message:'Тест'})).toBeNull();
  const args = {id:7, message:' Тест\n', immediate:false};
  expect(decide(send, args)).toEqual({action:'tool', name:'send', args:{id:7,message:args.message}});
  expect(decide(send, {id:7, message:' '})).toBeNull();
});

test('предложения с секретами и параметрами создания треда не заполняют форму', () => {
  expect(availableTools([schema('request_secret'), schema('list', {token:string}), send])).toEqual([send]);
  for (const args of [{folder:'/tmp'}, {message:'Bearer abc'}, {token:'abc'}])
    expect(safeArgs(args, fieldsFor(send))).toBeNull();
});

test('вызовы без параметров не переносят значения из другой формы', () => {
  for (const name of ['list','schedule_list','note_list','camera_frame','delivery'])
    expect(decide(schema(name), {id:7})).toEqual({action:'tool', name, args:{}});
});

test('схема определяет обязательные поля, допустимые значения и типы', () => {
  for (const name of ['read','stop','schedule_remove','note_get']) {
    const tool = schema(name, {id:number}, ['id']);
    expect(decide(tool, {id:'7'})).toBeNull();
    expect(decide(tool, {id:7}).args).toEqual({id:7});
  }
  for (const [name, key] of [['note_save','content'],['recall','query'],['send_file','path']]) {
    const tool = schema(name, {[key]:string, mode:{type:'string', enum:['a','b']}}, [key]);
    expect(decide(tool, {})).toBeNull();
    expect(decide(tool, {[key]:'abc', mode:'c'})).toBeNull();
    expect(decide(tool, {[key]:'abc'}).args).toEqual({[key]:'abc'});
  }
});

test('расписание требует ровно один способ задания времени', () => {
  const tool = schema('schedule_add', {at:string, cron:string, message:string}, ['message']);
  const args = {message:'Напомни', cron:'0 9 * * *'};
  expect(decide(tool, args).args).toEqual(args);
  expect(decide(tool, {message:'Напомни'})).toBeNull();
  expect(decide(tool, {...args, at:'2026-01-01T10:00Z'})).toBeNull();
});

test('для расписания доступны только показанные треды',()=>{
  const schedule = schema('schedule_add',{session_id:number,message:string,cron:string},['message']);
  const args = {session_id:7,message:'Проверка',cron:'0 9 * * *'};
  expect(decide(schedule,{...args,session_id:8})).toBeNull();
  expect(decide(schedule,args).args).toEqual(args);
});

test('имя Secretary разрешено, явные секреты заблокированы',()=>{
  const args = {id:7,message:'Проверь Secretary в /tmp/secretary'};
  expect(safeArgs(args,fieldsFor(send))).toEqual(args);
  expect(decide(send,args).args).toEqual(args);
  expect(decide(send,{...args,message:'Secretary API_KEY=abc'})).toBeNull();
});
