import { test, expect } from 'bun:test';
import { cacheHistory, activityStatus, groupSteps, progressEnabled, saveProgress } from './activity-status.js';

const step = {kind:'step', key:'a', cursor:4, tool:'mcp__secretary__send', summary:'secret'};
const thought = {kind:'thinking', cursor:3, text:'secret'};
const answer = {kind:'agent', cursor:5, text:'готово'};

test('делегирование, ответ и отчёт не оставляют активную группу', () => {
  for (const end of [answer, {kind:'report'}, {kind:'error'}]) {
    const items = groupSteps([thought, step, end], true, true);
    expect(items[0].steps[0].label).toBe("Отправка сообщения агенту");
    expect(items[0].live).toBeFalsy();
    expect(items[1]).toBe(end);
    expect(JSON.stringify(items)).not.toContain('secret');
  }
  expect(activityStatus([step, answer])).toBe('');
});

test('NO_REPLY, отключение сети и начало следующего хода не оживляют прежние шаги', () => {
  expect(groupSteps([step], true, true, 2)[0].live).toBe(true);
  expect(groupSteps([step], true, false)[0].live).toBeFalsy();
  expect(groupSteps([step], true, true, 6)[0].live).toBeFalsy();
  expect(groupSteps([thought, {kind:'writing'}], true, false)).toEqual([]);
  expect(groupSteps([step, answer, step], false, true)).toEqual([answer]);
  expect(activityStatus([thought, {kind:'writing'}])).toBe('Готовлю ответ…');
});

test('настройка сохраняет оба значения независимо от режима ответа', () => {
  const storage = globalThis.localStorage;
  const data = new Map();
  globalThis.localStorage = {getItem:k => data.get(k), setItem:(k,v) => data.set(k,v)};
  try {
    expect(progressEnabled()).toBe(true);
    for (const value of [false,true]) {
      expect(saveProgress(value)).toBe(true);
      expect(progressEnabled()).toBe(value);
    }
    expect([...data.keys()]).toEqual(['secretary-show-progress']);
  } finally { globalThis.localStorage = storage; }
});

test('после делегирования подготовка ответа завершает активный шаг', () => {
  const events = [step, {kind:'writing', cursor:5}];
  expect(groupSteps(events, true, true, 2)[0].live).toBeFalsy();
  expect(activityStatus(events, 2)).toBe('Готовлю ответ…');
  expect(groupSteps([...events, {...step, cursor:6}], true, true, 2).at(-1).live).toBe(true);
});

test('старый кэш и новые события не сохраняют рассуждения, параметры и неизвестные имена', () => {
  const cleaned = cacheHistory([thought, step, {...step, cursor:5, tool:'secret'}, answer]);
  expect(cleaned).toEqual([
    {kind:'step', cursor:4, tool:step.tool},
    {kind:'step', cursor:5, tool:'tool'},
    answer,
  ]);
  expect(cacheHistory(cleaned)).toEqual(cleaned);
});

const a = '0123456789abcdef', b = '0123456789abcdee';
const start = {kind:'step', cursor:10, key:'x', time:1740000000000, tool:'Bash',
  calls:[{tool:'Bash', id:a, action:'service'}, {tool:'Bash', id:b, action:'queue'}]};
const result = {kind:'stepResult', cursor:12, calls:[{id:b, status:'failed', exitCode:1, durationMs:42}]};

test('parallel calls match by ID even with reversed results and history restore', () => {
  const events = [start, result, {kind:'stepResult', cursor:13, calls:[{id:a, status:'ok'}]}];
  for (const list of [events, cacheHistory(events)]) {
    const [journal] = groupSteps(list, true, false);
    expect(journal.steps).toMatchObject([
      {tool:'Bash', label:'Проверка службы', time:start.time, status:'ok'},
      {tool:'Bash', label:'Проверка состояния очереди', status:'failed', durationMs:42, exitCode:1},
    ]);
    expect(journal.failed).toBe(true);
    expect(journal.live).toBeFalsy();
    expect(groupSteps(list,false,true)).toEqual([]);
  }
  expect(groupSteps([result],true,true)).toEqual([]);
  expect(groupSteps([start,answer,result],true,false)[0].steps[1].status).toBe('failed');
});

test('missing outcomes and interruption never imply success', () => {
  const end = {kind:'stepEnd', since:8, cursor:13};
  expect(groupSteps([start,result],true,false)[0].steps[0].status).toBe('unknown');
  const [journal] = groupSteps([start,result,end],true,false);
  expect(journal.cancelled).toBe(true);
  expect(journal.steps.map(r=>r.status)).toEqual(['cancelled','failed']);
  expect(groupSteps([start,result,{...end,since:11}],true,false)[0].cancelled).toBeFalsy();
});

test('cache accepts only known actions, public tools and fixed outcome fields', () => {
  const raw = {id:'PRIVATE', tool:'PRIVATE', action:'PRIVATE', status:'PRIVATE', exitCode:'PRIVATE', summary:'PRIVATE', output:'PRIVATE'};
  const list = [start,result].map(item=>({...item,time:'PRIVATE',text:'PRIVATE',calls:[raw]}));
  for (const clean of [cacheHistory(list), groupSteps(list,true,false)]) expect(JSON.stringify(clean)).not.toContain('PRIVATE');
});

test('public updates deduplicate against commentary and final answer, respect toggle', () => {
  const text = 'Проверяю состояние очереди';
  const summary = {kind:'progress',source:'codex',text,cursor:4};
  const update = {kind:'agent',text,progress:true,cursor:5};
  const final = {kind:'agent',text,cursor:6};
  expect(groupSteps([summary,update],true,true)).toEqual([summary]);
  expect(groupSteps([summary,update,final],true,false)).toEqual([final]);
  expect(groupSteps([summary,update],false,true)).toEqual([]);
  expect(cacheHistory([{...summary,raw:'PRIVATE'},{...summary,text:'PRIVATE'},thought])).toEqual([summary]);
  expect(activityStatus([summary])).toBe('');
});

test('сводка не завершает вызов, отказ одного инструмента не отменяет ход', () => {
  const id = 'aaaaaaaaaaaaaaaa';
  const start = {...step,calls:[{id},{id:'bbbbbbbbbbbbbbbb'}]};
  const summary = {kind:'progress',source:'codex',text:'Проверяю состояние очереди'};
  const items = [start,summary];
  expect(groupSteps(items,true,true)[0].live).toBe(true);
  items.push({kind:'stepResult',calls:[{id,status:'cancelled'}]});
  expect(groupSteps(items,true,true)[0].steps.map(s=>s.status)).toEqual(['cancelled','running']);
  const [journal] = groupSteps([...items,answer],true,false);
  expect(journal.cancelled).toBeFalsy();
  expect(journal.steps.map(s=>s.status)).toEqual(['cancelled','unknown']);
  expect(cacheHistory([{...summary,text:'test test'}])).toEqual([]);
});

test('отмена ожидающего сообщения не прерывает работающие инструменты', () => {
  const events = [start, {kind:'cancelled', byOwner:true, cursor:11, text:'другое сообщение'}];
  expect(groupSteps(events,true,true)[0].live).toBe(true);
  events.push({kind:'stepResult', cursor:12, calls:[a,b].map(id=>({id,status:'ok'}))}, answer);
  const [journal, cancelled] = groupSteps(events,true,false);
  expect(cancelled.kind).toBe('cancelled');
  expect(journal.cancelled).toBeFalsy();
  expect(journal.steps.map(row=>row.status)).toEqual(['ok','ok']);
});

test('реплика внутри вызова сохраняется рядом с единым журналом после синхронизации', () => {
  const send = {kind:'step', cursor:10, journalSince:9, key:'send', tool:'mcp__secretary__send', calls:[{id:a}]};
  const intro = {kind:'agent', cursor:11, text:'Сейчас проверю'};
  const sent = {kind:'stepResult', cursor:12, calls:[{id:a, status:'ok'}]};
  const read = {kind:'step', cursor:13, journalSince:9, tool:'mcp__secretary__read', calls:[{id:b}]};
  const done = {...answer, cursor:15};
  const items = [send,intro,sent,read,{...result,cursor:14},done];
  for (const list of [items,cacheHistory(items)]) {
    const rows = groupSteps(list,true,false);
    expect(rows.map(r=>r.kind)).toEqual(['steps','agent','agent']);
    expect(rows.slice(1)).toEqual([intro,done]);
    expect(rows[0].steps.map(s=>s.status)).toEqual(['ok','failed']);
    expect(rows[0].failed).toBe(true);
    expect(groupSteps(list,false,false)).toEqual([intro,done]);
  }
  expect(groupSteps(items.slice(0,4),true,true)[0].steps.map(s=>s.status)).toEqual(['ok','running']);
  for (const list of [
    [send,intro,sent,{...read,journalSince:12}],
    [{...send,journalSince:undefined},intro,sent,{...read,journalSince:undefined}],
    [send,intro,sent,done,{...read,journalSince:15}], [send,intro,sent,{kind:'user'},read],
    [send,intro,{kind:'stepEnd',since:9},sent,read], [send,intro,sent,{kind:'error'},read],
  ]) expect(groupSteps(list,true,false).filter(m=>m.kind==='steps')).toHaveLength(2);
  expect(groupSteps([send,intro,sent,read],true,true,12).filter(m=>m.kind==='steps')).toHaveLength(2);
});

test('ошибка до первого шага нового хода не портит предыдущий журнал', () => {
  const ok = {...step, journalSince:2, calls:[{tool:'Bash',status:'ok'}]};
  const failure = {kind:'error', cursor:8, text:'Ошибка сжатия'};
  for (const prefix of [[ok], [ok,answer]]) {
    const next = {...failure,journalSince:7};
    const rows = groupSteps(cacheHistory([...prefix,next]),true,false);
    expect(rows[0].failed).toBeFalsy();
    expect(rows.at(-1)).toEqual(next);
    expect(groupSteps([...prefix,{...failure,journalSince:2}],true,false)[0].failed).toBe(true);
  }
});
