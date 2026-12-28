import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Facts } from './facts';

let db: Database;
let facts: Facts;
const input = { key: 'Напитки', value: 'Зелёный чай', version: 0, source: 'чат' };

beforeEach(() => {
  db = new Database(':memory:');
  facts = new Facts(db);
});
afterEach(() => db.close());

test('повтор создания и правки сохраняет версию и время, конфликт не меняет факт', () => {
  const first = facts.save('a', input);
  expect(first.version).toBeGreaterThan(0);
  expect(new Date(first.updatedAt).toISOString()).toBe(first.updatedAt);
  expect(facts.save('a', input)).toEqual(first);
  expect(() => facts.save('a', { ...input, value: 'кофе' })).toThrow();
  const edit = { ...first, value: 'кофе', source: 'встреча' };
  const next = facts.save('a', edit);
  expect(next.version).not.toBe(first.version);
  expect(facts.save('a', edit)).toEqual(next);
  expect(() => facts.save('a', first)).toThrow();
  expect(() => facts.save('a', { ...next, key: 'Еда' })).toThrow();
  expect(facts.list('a')).toEqual([next]);
  expect(facts.search('a', 'чай')).toEqual([]);
  expect(facts.search('a', 'кофе')).toEqual([next]);
});

test('scope изолирует все операции, версии общие и не повторяются после удаления', () => {
  const a = facts.save('a', input);
  const b = facts.save('b', input);
  expect(a.version).not.toBe(b.version);
  expect(facts.list('a')).toEqual([a]);
  expect(facts.search('b', 'чай')).toEqual([b]);
  expect(() => facts.save('a', { ...b, value: 'вода' })).toThrow();
  expect(() => facts.forget('a', b.key, b.version)).toThrow();
  facts.forget('a', a.key, a.version);
  expect(facts.search('a', 'чай')).toEqual([]);
  expect(facts.list('b')).toEqual([b]);
  facts.forget('b', b.key, b.version);
  const newStore = new Facts(db);
  const again = newStore.save('a', input);
  expect([a.version, b.version]).not.toContain(again.version);
  expect(() => newStore.forget('a', a.key, a.version)).toThrow();
  expect(() => newStore.save('a', { ...a, value: 'вода' })).toThrow();
});

test('поиск учитывает тему, формы слов, ё и лимит, игнорирует источник', () => {
  const topic = facts.save('a', { ...input, key: 'Отчёты', value: 'за неделю' });
  for (let i = 0; i < 6; i++) facts.save('a', { ...input, key: 'Проект ' + i, value: 'Копия отчёта' });
  expect(facts.search('a', 'ОТЧЕТАМИ', 1)).toEqual([topic]);
  expect(facts.search('a', 'отчёт')).toHaveLength(5);
  expect(facts.search('a', 'проектах', 10)).toHaveLength(6);
  for (const q of ['', ' "*() ', 'чат', 'самолёт']) expect(facts.search('a', q)).toEqual([]);
});

test('границы считаются в символах Unicode, управляющие символы запрещены', () => {
  for (const [field, max] of Object.entries({ key: 60, value: 300, source: 150 })) {
    const text = '😀'.repeat(max);
    facts.save(field, { ...input, [field]: text });
    for (const bad of [text + 'я', 'а\n', 'а\0', 'а\u0085', null, ...(field === 'source' ? [] : ['', ' '])])
      expect(() => facts.save('empty', { ...input, [field]: bad })).toThrow();
  }
  expect(facts.list('empty')).toEqual([]);
  facts.save('a', { key: 'я', value: 'я', version: 0, source: '' });
});

test('ошибка записи новой версии восстанавливает факт и поиск', () => {
  const first = facts.save('a', input);
  db.run(`CREATE TRIGGER fail_insert BEFORE INSERT ON facts BEGIN
    SELECT RAISE(ABORT, 'write failed');
  END`);
  expect(() => facts.save('a', { ...first, value: 'вода' })).toThrow('write failed');
  expect(facts.list('a')).toEqual([first]);
  expect(facts.search('a', 'чай')).toEqual([first]);
  expect(facts.search('a', 'вода')).toEqual([]);
});

test('поиск среди 10 000 синтетических фактов', () => {
  for (let i = 0; i < 10_000; i++)
    facts.save('a', { ...input, key: 'Проект ' + i, value: 'Отчёт группы' + (i % 100) });
  for (const query of ['группы42', 'отчёты']) {
    const start = performance.now();
    let count = 0;
    for (let i = 0; i < 50; i++) count += facts.search('a', query).length;
    const ms = (performance.now() - start) / 50;
    expect(count).toBe(250);
    console.log(`«${query}», 10 000 фактов, среднее за 50 запросов: ${ms.toFixed(3)} мс`);
  }
});

test('точный ключ опережает более короткое совпадение в значении', () => {
  const match = facts.save('a',{...input,key:'режим',value:'подробно '.repeat(30)});
  facts.save('a',{...input,key:'режим проекта',value:'режим'});
  expect(facts.search('a','Режим',1)).toEqual([match]);
});

test('распознаваемые секреты не попадают в память и индекс', () => {
  for (const [key,value] of [
    ['API key','synthetic'],
    ['JSON','{"password":"fixture"}'],
    ['адрес','postgresql://demo:fixture@localhost/db'],
    ['доступ','password: test-only'],
    ['проект','ghp_'+'a'.repeat(36)],
    ['подключение','Bearer test-fixture-not-a-real-key'],
    ['Пароль','тестовая строка'],
  ]) expect(()=>facts.save('a',{...input,key,value})).toThrow();
  expect(facts.search('a','подключение')).toEqual([]);
  expect(facts.list('a')).toEqual([]);
});
