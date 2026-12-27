import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { AutoSkills } from './auto-skills';
import { checkAccess } from './skill-runtime';
import { AndroidActions } from './android';

const hostZone = process.env.TZ;
afterAll(() => {
  if (hostZone === undefined) delete process.env.TZ;
  else process.env.TZ = hostZone;
});

const correction = 'Считай только готовые по дате завершения, без даты отдельно, по номеру, сверь номера и количество';
const request = 'Сводка выполненных за вчера\nA | готово | 2026-05-10T09:00Z | –';

const auto = {v:1,basis:'completed_at',state:'done_only',order:'by_id',missing:'separate',check:'count_and_ids'};

function complete(skills:AutoSkills, text:string, now = Date.now(), candidate = auto) {
  const pilot = skills.begin({requestId:crypto.randomUUID(),text},now);
  if (!pilot) return;
  pilot.proposal?.submit({auto:candidate});
  skills.finish(pilot, 'Ответ', 1, now);
}

test('две поправки, проверка версии, отказ, улучшение, повторное применение, откат и отключение', async () => {
  const db = new Database(':memory:');
  const skills = new AutoSkills(db);
  const example = (id: string, text: string, candidate = auto) => {
    complete(skills, request.replace('A |',id + ' |'));
    complete(skills, text, Date.now(), candidate);
  };
  const twice = (text: string, candidate = auto) => { example('A',text,candidate); example('B',text,candidate); };
  twice(correction);
  expect(skills.view().versions).toEqual([]);
  skills.decide('enable', 0, 0);
  example('A',correction);
  twice('Цитата: ' + correction);
  expect(skills.view().versions).toEqual([]);
  example('A',correction);
  twice(correction);
  expect(skills.view().versions).toHaveLength(1);
  expect(skills.run(request)).toBeNull();
  expect(() => skills.decide('approve', 1, 1)).toThrow();
  expect(() => skills.decide('restore', 1, 2)).toThrow();
  skills.decide('approve', 1, 2);
  expect(new AutoSkills(db).run(request)?.instruction).toContain('отдельно вне итога');
  expect(skills.run('Не надо. ' + request)).toBeNull();
  expect(skills.run('Сводка работ: нет списка')).toBeNull();
  twice(correction);
  expect(skills.view().versions).toHaveLength(1);
  const improved = correction.replace('номеру','времени завершения').replace('отдельно','уточняй');
  twice(improved,{...auto,order:'by_completion',missing:'ask'});
  skills.decide('reject', 2, 4);
  expect(() => skills.decide('restore', 2, 5)).toThrow();
  twice(improved,{...auto,order:'by_completion',missing:'ask'});
  expect(skills.run(request)?.version).toBe(1);
  expect(skills.view().versions).toHaveLength(1);
  twice(improved.replace('номера и количество','количество').replace('сверь','проверь'),{...auto,order:'by_completion',missing:'ask',check:'count'});
  skills.decide('approve', 3, 6);
  expect(skills.run(request)?.instruction).toContain('уточни даты');
  skills.decide('restore', 1, 7);
  expect(skills.run(request)?.version).toBe(1);
  expect(() => skills.run(request, {capabilities: [], permissions: []})).toThrow();
  const android = new AndroidActions();
  android.register(() => {}, ['telegram']);
  const {access} = await android.run({action:'capabilities'}) as any;
  const summary = skills.run(request)!;
  expect(summary).toMatchObject({capabilities:['summary.text'], permissions:[]});
  expect(() => skills.run(request, access)).toThrow('недоступны');
  expect(() => checkAccess({capabilities:['android.open','app.telegram'],permissions:['android.session']},summary)).toThrow();
  skills.decide('disable', 0, 8);
  expect(skills.run(request)).toBeNull();
  db.close();
});

test('наличие камеры не заменяет разрешение устройства', () => {
  const required = {capabilities:['camera'], permissions:['android.permission.CAMERA']};
  expect(() => checkAccess(required, required)).not.toThrow();
  expect(() => checkAccess(required, {...required, permissions:[]})).toThrow();
  expect(() => checkAccess(required, {...required, capabilities:[]})).toThrow();
});

test('пример #170, граница UTC, неизвестная дата, дубликаты, истечение окна и неуспешный ход', () => {
  const db = new Database(':memory:');
  const skills = new AutoSkills(db);
  const input = `Сводка выполненных за вчера
B | готово | 2026-05-10T09:00Z | 2026-05-11T09:00Z
A | готово | 2026-05-11T09:00Z | 2026-05-12T00:00Z
C | готово | 2026-05-10T10:00Z | –`;
  skills.decide('enable', 0, 0);
  complete(skills, input, 0);
  complete(skills, correction, 1800001);
  complete(skills, input);
  skills.begin();
  complete(skills, correction);
  complete(skills, request);
  complete(skills, correction);
  expect(skills.view().versions).toHaveLength(0);
  complete(skills, input);
  complete(skills, correction);
  skills.decide('approve',1,2);
  expect(skills.run(input, undefined, Date.parse('2026-05-12T12:00Z'))?.control)
    .toEqual({ids:['B'], count:1, separate:['C']});
  expect(skills.run(input.replace('A |','B |'))).toBeNull();
  expect(skills.run(input.replace('05-12','02-31'))).toBeNull();
  db.close();
});

function fixture() {
  const db = new Database(':memory:');
  const skills = new AutoSkills(db);
  skills.decide('enable', 0, 0);
  function example(id: string, time: number, delay = 0) {
    complete(skills, request.replace('A |', id + ' |'), time);
    complete(skills, correction, time + delay);
  }
  return {db, skills, example};
}

test('поправка принимается строго до истечения 30 минут', () => {
  const {db, skills, example} = fixture();
  example('A', 0, 1_800_000);
  example('B', 2_000_000);
  expect(skills.view().versions).toHaveLength(0);
  example('C', 3_000_000, 1_799_999);
  expect(skills.view().versions).toHaveLength(1);
  db.close();
});

test('30 суток с первого сигнала, повтор списка не продлевает срок после перезапуска', () => {
  const {db, skills, example} = fixture();
  const ttl = 30 * 86_400_000;
  example('A', 0);
  const restarted = new AutoSkills(db);
  complete(restarted, request.replace('09:00Z','10:00:00.000+01:00'), ttl - 1);
  complete(restarted, correction, ttl - 1);
  example('B', ttl);
  expect(skills.view().versions).toHaveLength(0);
  example('C', 2 * ttl - 1);
  expect(skills.view().versions).toHaveLength(1);
  db.close();
});

test('digest различает регистр, игнорирует порядок, смещение и точность записи', () => {
  const {db, skills} = fixture();
  const row = request.split('\n')[1];
  const other = row.replace('A |','B |');
  function correct(first: string, second: string) {
    complete(skills, ['Сводка выполненных за вчера', first, second].join('\n'));
    complete(skills, correction);
  }
  correct(row, other);
  correct(other, row.replace('09:00Z','11:00:00.000+02:00'));
  expect(skills.view().versions).toHaveLength(0);
  correct(other, row.replace('A |','a |'));
  expect(skills.view().versions).toHaveLength(1);
  db.close();
});

function approved() {
  const setup = fixture();
  setup.example('A', 0);
  setup.example('B', 1);
  setup.skills.decide('approve', 1, 2);
  return setup;
}

test('закрытый словарь, единственность маркеров и строгая проверка строк', () => {
  const {db, skills} = approved();
  const row = 'a-1 | открыто | 2024-02-29T09:00:01.123-03:30 | –';
  expect(skills.run('Подготовь отчёт по завершённым за вчера\n' + row)).toBeTruthy();
  expect(skills.run('Дай, пожалуйста, итоги выполненного за неделю!\n' + row)).toBeTruthy();
  for (const [field,bad] of [
    ['a-1','a_1'], ['открыто','в работе'], ['2024-02-29','2025-02-29'],
    ['09:00','24:00'], ['-03:30','+24:00'], ['–','-'], [':01.123','.123'],
  ]) {
    expect(skills.run('Сводка выполненных за вчера\n' + row.replace(field,bad))).toBeNull();
  }
  for (const bad of ['не ', 'план ', 'вчера ', 'сводка ', 'выполненных ', 'цитируй ', 'за неделю '])
    expect(skills.run(bad + request)).toBeNull();
  expect(skills.run(request.replace('за вчера','неделю'))).toBeNull();
  db.close();
});

test('календарная неделя с понедельника и день перехода DST, ASCII и правая граница', () => {
  const {db, skills} = approved();
  process.env.TZ = 'America/New_York';
  const rows = [
    ['x','2026-03-02T04:59:59.999Z'], ['a','2026-03-02T05:00Z'],
    ['Z','2026-03-08T05:00Z'], ['B','2026-03-09T03:59:59.999Z'],
    ['X','2026-03-09T04:00Z'], ['z','–'], ['A','–'],
  ].map(([id,end]) => id + ' | готово | 2026-01-01T00:00Z | ' + end);
  const run = (period:string, now:string) => skills.run(['Сводка выполненных за ' + period, ...rows].join('\n'), undefined, Date.parse(now))?.control;
  expect(run('неделю','2026-03-04T12:00Z')).toEqual({ids:['B','Z','a'], count:3, separate:['A','z']});
  expect(run('вчера','2026-03-09T04:00Z')).toEqual({ids:['B','Z'], count:2, separate:['A','z']});
  expect(run('сегодня','2026-03-09T04:00Z')).toEqual({ids:['X'], count:1, separate:['A','z']});
  process.env.TZ = 'Asia/Krasnoyarsk';
  expect(run('сегодня','2026-03-09T04:00Z')).toEqual({ids:['B','X'], count:2, separate:['A','z']});
  db.close();
});

test('отказ сохраняется после перезапуска, другая процедура сортирует равные даты по ASCII', () => {
  const {db, skills, example} = fixture();
  example('A', 0);
  example('B', 1);
  skills.decide('reject', 1, 2);
  const restarted = new AutoSkills(db);
  for (const id of ['C','D']) {
    complete(restarted, request.replace('A |',id + ' |'));
    complete(restarted, correction);
  }
  expect(restarted.view().versions).toHaveLength(0);
  for (const id of ['E','F']) {
    complete(restarted, request.replace('A |',id + ' |'));
    complete(restarted, correction.replace('номеру','времени завершения'),Date.now(),{...auto,order:'by_completion'});
  }
  restarted.decide('approve', 2, 4);
  process.env.TZ = 'UTC';
  const input = `Сводка выполненных за сегодня
a | готово | 2026-03-01T00:00Z | 2026-03-01T01:00Z
Z | готово | 2026-03-01T00:00Z | 2026-03-01T02:00+01:00
z | готово | 2026-03-01T00:00Z | 2026-03-01T00:00Z`;
  expect(restarted.run(input, undefined, Date.parse('2026-03-01T12:00Z'))?.control)
    .toEqual({ids:['z','Z','a'], count:3, separate:[]});
  db.close();
});

test('после сводки несвязанная просьба не получает предыдущий список и ответ', () => {
  const db = new Database(':memory:');
  const skills = new AutoSkills(db);
  skills.decide('enable', 0, 0);
  for (const text of ['Исправь ошибки в письме', 'Считай расходы', 'Проверяй только готовые письма']) {
    complete(skills, request);
    expect(skills.begin({requestId:crypto.randomUUID(), text})).toBeUndefined();
  }
  db.close();
});

test('повтор того же списка с другой декларацией не становится первым примером новой пары', () => {
  const db = new Database(':memory:');
  const skills = new AutoSkills(db);
  skills.decide('enable',0,0);
  complete(skills, request);
  complete(skills, correction);
  for (const id of ['A','B','C']) {
    complete(skills,request.replace('A |',id+' |'));
    complete(skills,correction.replace('отдельно','уточняй'),Date.now(),{...auto,missing:'ask'});
    expect(skills.view().versions).toHaveLength(id==='C'?1:0);
  }
  db.close();
});

test('выключение сбрасывает черновик без запрета нового обучения', () => {
  const db = new Database(':memory:');
  const skills = new AutoSkills(db);
  for (const revision of [0,3]) {
    skills.decide('enable',0,revision);
    expect(skills.view().versions).toHaveLength(0);
    for (const id of ['A','B']) {
      complete(skills,request.replace('A |',id+' |'));
      complete(skills,correction);
    }
    const reopened = new AutoSkills(db);
    expect(reopened.view().versions.map(v=>v.state)).toEqual(['pending']);
    expect(reopened.run(request)).toBeNull();
    reopened.decide('disable',0,revision+2);
  }
  db.close();
});

test('цитата и вопрос не создают сигналов', () => {
  const db = new Database(':memory:');
  const skills = new AutoSkills(db);
  skills.decide('enable',0,0);
  for (const title of ['«Сводка выполненных за вчера»','"Сводка выполненных за вчера"','“Сводка выполненных за вчера”'])
    expect(skills.begin({text:title+request.slice(request.indexOf('\n')),requestId:crypto.randomUUID()})).toBeUndefined();
  complete(skills,request);
  expect(skills.begin({text:correction+'?',requestId:crypto.randomUUID()})).toBeUndefined();
  db.close();
});

test('для сотни длинных ID модель получает границы периода без эталонного ответа', () => {
  const {db,skills} = approved();
  const rows = Array.from({length:100},(_,i) => String(100-i).padStart(32,'0')+' | готово | 2026-05-10T09:00Z | –');
  const text = ['Сводка выполненных за вчера',...rows].join('\n');
  const pilot = skills.begin({requestId:crypto.randomUUID(),text})!;
  expect(pilot.text).toBe(text);
  expect(pilot.prompt.length).toBeLessThanOrEqual(1200);
  expect(pilot.prompt).toContain('Период [');
  expect(pilot.prompt).not.toContain('0000000000');
  expect(pilot.prompt).not.toContain('Контроль Host');
  db.close();
});

test('после закрытия БД сохраняются первый сигнал и карточка, окно поправки не переносится', () => {
  const dir = mkdtempSync(join(tmpdir(),'summary-'));
  function restart(check:(skills:AutoSkills)=>void) {
    const db = new Database(join(dir,'test.sqlite'));
    try { check(new AutoSkills(db)); } finally { db.close(); }
  }
  try {
    restart(skills => {
      skills.decide('enable',0,0);
      complete(skills,request);
      complete(skills,correction);
      complete(skills,request.replace('A |','B |'));
    });
    restart(skills => {
      complete(skills,correction);
      expect(skills.view().versions).toHaveLength(0);
      complete(skills,request.replace('A |','B |'));
      complete(skills,correction);
    });
    restart(skills => {
      expect(skills.view().versions.map(v=>v.state)).toEqual(['pending']);
      expect(skills.run(request)).toBeNull();
    });
  } finally { rmSync(dir,{recursive:true}); }
});
