import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { AutoSkills } from './auto-skills';
import { checkAccess } from './skill-runtime';
import { AndroidActions } from './android';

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
