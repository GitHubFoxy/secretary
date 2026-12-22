import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { AutoSkills, checkAccess } from './auto-skills';

const correction = 'Считай только готовые по дате завершения, без даты отдельно, по номеру, сверь номера и количество';
const request = 'Сводка выполненных за вчера\nA | готово | 2026-05-10T09:00Z | –';

const auto = {v:1,basis:'completed_at',state:'done_only',order:'by_id',missing:'separate',check:'count_and_ids'};

function complete(skills:AutoSkills, text:string, now = Date.now(), candidate = auto) {
  const pilot = skills.begin({requestId:crypto.randomUUID(),text},now);
  if (!pilot) return;
  pilot.proposal?.submit({auto:candidate});
  skills.finish(pilot, 'Ответ', 1, now);
}

test('две поправки, проверка версии, отказ, улучшение, повторное применение, откат и отключение', () => {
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
  skills.decide('approve', 3, 6);
  expect(skills.run(request)?.instruction).toContain('уточни даты');
  skills.decide('restore', 1, 7);
  expect(skills.run(request)?.version).toBe(1);
  expect(() => skills.run(request, {capabilities: [], permissions: []})).toThrow();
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
