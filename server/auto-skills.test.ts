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

test('две поправки, проверка версии, отказ, улучшение, повторное применение, откат и отключение', async () => {
  const db = new Database(':memory:');
  const skills = new AutoSkills(db);
  const example = (id: string, text: string) => {
    skills.finish(request.replace('A |',id + ' |'));
    skills.finish(text);
  };
  const twice = (text: string) => { example('A',text); example('B',text); };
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
  twice(improved);
  skills.decide('reject', 2, 4);
  expect(() => skills.decide('restore', 2, 5)).toThrow();
  twice(improved);
  expect(skills.run(request)?.version).toBe(1);
  expect(skills.view().versions).toHaveLength(1);
  twice(improved.replace('номера и количество','количество').replace('сверь','проверь'));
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
  process.env.TZ = 'UTC';
  const input = `Сводка выполненных за вчера
B | готово | 2026-05-10T09:00Z | 2026-05-11T09:00Z
A | готово | 2026-05-11T09:00Z | 2026-05-12T00:00Z
C | готово | 2026-05-10T10:00Z | –`;
  skills.decide('enable', 0, 0);
  skills.finish(input, 0);
  skills.finish(correction, 1800001);
  skills.finish(input);
  skills.finish();
  skills.finish(correction);
  skills.finish(request);
  skills.finish(correction);
  expect(skills.view().versions).toHaveLength(0);
  skills.finish(input);
  skills.finish(correction);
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
    skills.finish(request.replace('A |', id + ' |'), time);
    skills.finish(correction, time + delay);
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
  restarted.finish(request.replace('09:00Z','10:00:00.000+01:00'), ttl - 1);
  restarted.finish(correction, ttl - 1);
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
    skills.finish(['Сводка выполненных за вчера', first, second].join('\n'));
    skills.finish(correction);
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
    restarted.finish(request.replace('A |',id + ' |'));
    restarted.finish(correction);
  }
  expect(restarted.view().versions).toHaveLength(0);
  for (const id of ['E','F']) {
    restarted.finish(request.replace('A |',id + ' |'));
    restarted.finish(correction.replace('номеру','времени завершения'));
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
