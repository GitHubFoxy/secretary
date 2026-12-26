import { afterEach, beforeEach, expect, test } from 'bun:test';
import { FixtureImport } from './import';

const raw = await Bun.file(new URL('synthetic.json', import.meta.url)).text();
const {items} = JSON.parse(raw);
const pack = (...items: unknown[]) => JSON.stringify({format:'hermes-synthetic-v1', items});
const all = ['USER.md', 'MEMORY.md', 'message:demo:1', 'message:demo:2', 'skill:demo-review'];
let archive: FixtureImport;
beforeEach(() => { archive = new FixtureImport(); });
afterEach(() => { archive.db.close(); });
const rows = () => archive.db.query('SELECT * FROM archive ORDER BY id').all();
function approve(keys: string[], input = raw) {
  return archive.apply(input, keys, archive.preview(input, keys).fingerprint);
}

test('превью не пишет, выбор и содержимое связаны с согласованием', () => {
  const preview = archive.preview(raw, [all[0]]);
  expect(preview.items.map(r => r.key)).toEqual(all);
  expect(preview.items.filter(r => r.selected)).toHaveLength(1);
  expect(() => approve([])).toThrow();
  expect(() => archive.apply(raw, [all[0]], '')).toThrow();
  expect(() => archive.apply(raw, [all[1]], preview.fingerprint)).toThrow();
  expect(() => archive.apply(raw.replace('Лира','Вега'), [all[0]], preview.fingerprint)).toThrow();
  for (const keys of [['unknown'], [all[0], all[0]]]) expect(() => approve(keys)).toThrow();
  expect(rows()).toEqual([]);
  archive.apply(raw, [all[0]], preview.fingerprint);
  expect(rows()).toMatchObject([{key:all[0], text:items[0].text}]);
  expect(() => archive.apply(raw, [all[0]], preview.fingerprint)).toThrow();
});

test('повтор без дублей, откат не затрагивает предыдущий пакет', () => {
  const first = approve([all[0]]);
  const before = rows();
  const second = approve(all);
  expect(second).toMatchObject({inserted:4, duplicates:1});
  expect(rows().map((r:any) => r.text)).toEqual(items.map((r:any) => r.text));
  expect(rows().slice(2,4)).toMatchObject([{role:'user'}, {role:'assistant'}]);
  expect(approve(all)).toEqual({batch:null, inserted:0, duplicates:5});
  expect(archive.rollback(second.batch!)).toBe(4);
  expect(rows()).toEqual(before);
  expect(() => archive.rollback(second.batch!)).toThrow();
  expect(archive.rollback(first.batch!)).toBe(1);
  expect(rows()).toEqual([]);
});

test('изменение после превью и конфликт с архивом не дают перезаписать данные', () => {
  approve([all[1]]);
  const old = archive.preview(raw, all);
  archive.db.run("UPDATE archive SET text='другая версия'");
  expect(() => archive.apply(raw, all, old.fingerprint)).toThrow('согласование');
  expect(archive.preview(raw).items[1].status).toBe('conflict');
  expect(() => approve(all)).toThrow('Конфликт');
  expect(rows()).toMatchObject([{text:'другая версия'}]);
  expect(approve([all[0]]).inserted).toBe(1);
});

for (const sql of [
  "UPDATE archive SET text='правка' WHERE id=2",
  "UPDATE archive SET batch='other' WHERE id=2",
  "DELETE FROM archive WHERE id=2",
  "INSERT INTO archive(key,text,batch) SELECT 'extra','x',batch FROM archive LIMIT 1",
]) test('откат полностью отменён при конфликте: ' + sql, () => {
  const {batch} = approve(all);
  archive.db.run(sql);
  const changed = rows();
  expect(() => archive.rollback(batch!)).toThrow('Конфликт');
  expect(rows()).toEqual(changed);
});

test('сбой SQLite посреди записи не оставляет частичный импорт', () => {
  archive.db.run("CREATE TRIGGER stop BEFORE INSERT ON archive WHEN NEW.key='MEMORY.md' BEGIN SELECT RAISE(ABORT,'stop'); END");
  expect(() => approve(all)).toThrow('stop');
  expect(rows()).toEqual([]);
});

test('отклоняются неверные поля, недопустимые идентификаторы, роли и повторные ключи', () => {
  for (const input of [
    '{', '{}', pack(), pack(null), pack(items[0], items[0]), pack({...items[0], path:'file'}),
    pack({...items[0], text:'  '}), pack({...items[1], text:'a\0b'}), pack({...items[1], text:123}),
    pack({...items[2], role:'system'}), pack({...items[2], position:-1}), pack({...items[3], session:'../x'}),
    pack({...items[4], name:'../x'}), pack({...items[4], name:'different'}), pack({...items[4], text:'bad'}),
    pack({...items[0],kind:'other'}), raw.replace('hermes-synthetic-v1','other'),
  ]) expect(() => archive.preview(input)).toThrow();
  expect(rows()).toEqual([]);
});

test('границы количества, размера UTF-8 и пакета до разбора', () => {
  const many = Array.from({length:129}, (_,i) => ({...items[2], position:i+1}));
  expect(archive.preview(pack(...many.slice(0,128))).items).toHaveLength(128);
  expect(() => archive.preview(pack(...many))).toThrow();
  const text = 'я'.repeat(32768);
  expect(archive.preview(pack({...items[0],text})).items).toHaveLength(1);
  expect(() => archive.preview(pack({...items[0],text:text+'a'}))).toThrow();
  expect(() => archive.preview(raw.padEnd(524289))).toThrow('размер');
});

test('частичное удаление не теряет квитанцию и допускает повтор после устранения причины', () => {
  const {batch} = approve(all);
  const before = rows();
  archive.db.run("CREATE TRIGGER keep BEFORE DELETE ON archive WHEN OLD.id=2 BEGIN SELECT RAISE(IGNORE); END");
  expect(() => archive.rollback(batch!)).toThrow('откат');
  expect(rows()).toEqual(before);
  archive.db.run('DROP TRIGGER keep');
  expect(archive.rollback(batch!)).toBe(5);
});

test('после отката нельзя использовать старое согласование', () => {
  const preview = archive.preview(raw, all);
  const {batch} = archive.apply(raw, all, preview.fingerprint);
  archive.rollback(batch!);
  expect(() => archive.apply(raw, all, preview.fingerprint)).toThrow('согласование');
  expect(rows()).toEqual([]);
});

test('откат другого пакета отменяет прежнее подтверждение', () => {
  const {batch} = approve([all[0]]);
  const other = pack(items[1]);
  const keys = [all[1]];
  const stale = archive.preview(other, keys);
  archive.rollback(batch!);
  expect(() => archive.apply(other, keys, stale.fingerprint)).toThrow();
  expect(rows()).toEqual([]);
  expect(approve(keys,other).inserted).toBe(1);
});
