import {afterEach, beforeEach, expect, test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {hermesImport} from './hermes-import';
import {openDatabase, recall} from './database';
import {testWithRoot} from './test-fixtures/root';

const source = await Bun.file(new URL('../tests/hermes-import/synthetic.json', import.meta.url)).text();
const {items} = JSON.parse(source);
const pack = (...items: unknown[]) => JSON.stringify({format:'hermes-synthetic-v1',items});
let db: Database;
beforeEach(() => { db = new Database(':memory:'); });
afterEach(() => db.close());
const list = () => hermesImport(db, {action:'list'}).batches;
function preview(selected?: number[], raw = source) {
  return hermesImport(db, {type:'hermesImport', requestId:'demo', action:'preview', source:raw, selected}).preview!;
}
function apply(selected: number[], raw = source, digest = preview(selected,raw).digest) {
  return hermesImport(db, {action:'apply',source:raw,selected,digest}).batches;
}

test('Превью, точный контракт WS и выбор с нуля. Данные не выходят из архива', () => {
  const keys = ['USER.md','MEMORY.md','message:demo:1','message:demo:2','skill:demo-review'];
  const first = preview();
  expect(first.items).toEqual(keys.map((key,i) => ({key,text:items[i].text,role:items[i].role??null,duplicate:false})));
  expect(first.digest).toBe(preview([]).digest);
  expect(list()).toEqual([]);
  expect(() => hermesImport(db,{action:'apply',source,digest:first.digest})).toThrow();
  expect(() => hermesImport(db,{action:'apply',source,selected:[0]})).toThrow();
  const approved = preview([4,0]);
  const [batch] = apply([0,4],source,approved.digest);
  expect(batch).toEqual({
    id:expect.any(String), created:expect.any(Number), digest:expect.any(String), count:2,
    items:[{key:keys[0],text:items[0].text,role:null},{key:keys[4],text:items[4].text,role:null}],
  });
  expect(list()).toEqual([batch]);
  expect(db.query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").values())
    .toEqual([['hermes_batches'],['hermes_state']]);
});

test('Роль автора видна до подтверждения и в архиве', () => {
  const raw = source.replace('hermes-synthetic-v1','hermes-archive-v1');
  const roles = ['user','assistant'];
  expect(preview([],raw).items.slice(2,4).map(i=>i.role)).toEqual(roles);
  expect(apply([2,3],raw)[0].items.map(i=>i.role)).toEqual(roles);
});

test('Согласование привязано к источнику, выбору и конкретной БД', () => {
  const {digest} = preview([0]);
  expect(() => apply([1],source,digest)).toThrow();
  expect(() => apply([0],source+' ',digest)).toThrow();
  expect(() => apply([0],source.replace('Лира','Вега'),digest)).toThrow();
  const other = new Database(':memory:');
  try {
    expect(() => hermesImport(other,{action:'apply',selected:[0],source,digest})).toThrow();
  } finally { other.close(); }
  for (const selected of [[0,0],[-1],[1.5],['0'],[5],null,{},'0']) {
    expect(() => hermesImport(db,{action:'preview',source,selected})).toThrow();
  }
  expect(list()).toEqual([]);
});

test('Дубли не попадают в новый пакет, откат не затрагивает чужие записи', () => {
  const [first] = apply([0,2]);
  expect(preview().items.map(i=>i.duplicate)).toEqual([true,false,true,false,false]);
  expect(apply([0,2])).toEqual([first]);
  const [second] = apply([0,1,2,3]);
  expect(second.count).toBe(2);
  expect(list()).toEqual([second,first]);
  for (const wrong of [{id:first.id,digest:second.digest},{id:second.id},{id:'bad',digest:first.digest}]) {
    expect(() => hermesImport(db,{action:'rollback',...wrong})).toThrow();
  }
  expect(list()).toEqual([second,first]);
  const undo = {action:'rollback',id:second.id,digest:second.digest};
  expect(hermesImport(db,undo)).toEqual({batches:[first]});
  expect(() => hermesImport(db,undo)).toThrow();
});

test('Конфликт текста или роли отменяет весь пакет', () => {
  const initial = apply([2]);
  for (const record of [{...items[2],role:'assistant'},{...items[2],text:'Другая строка'}]) {
    const raw = pack(items[1],record);
    expect(() => apply([0,1],raw,preview([],raw).digest)).toThrow('Конфликт');
    expect(list()).toEqual(initial);
  }
});

testWithRoot('Два соединения и повторное открытие. Откат не оживляет старое согласование', root => {
  const path = root+'/demo.sqlite';
  const a = new Database(path), b = new Database(path);
  const input = {source,selected:[1]};
  try {
    const digest = hermesImport(a,{action:'preview',...input}).preview!.digest;
    const commit = {action:'apply',...input,digest};
    const [batch] = hermesImport(b,commit).batches;
    expect(() => hermesImport(a,commit)).toThrow();
    hermesImport(b,{action:'rollback',id:batch.id,digest:batch.digest});
    expect(() => hermesImport(a,commit)).toThrow();
    const latest = hermesImport(a,{action:'preview',...input}).preview!.digest;
    hermesImport(a,{...commit,digest:latest});
  } finally { a.close(); b.close(); }
  const reopened = new Database(path);
  try { expect(hermesImport(reopened,{action:'list'}).batches[0].count).toBe(1); }
  finally { reopened.close(); }
});

for (const change of ["payload='[]'", "created=0", "digest='other'", "id='other'"]) {
  test('Подмена блокирует выдачу и откат: '+change, () => {
    const [batch] = apply([1,4]);
    db.run('UPDATE hermes_batches SET '+change);
    expect(list).toThrow();
    expect(() => hermesImport(db,{action:'rollback',id:batch.id,digest:batch.digest})).toThrow();
    expect(db.query('SELECT count(*) FROM hermes_batches').values()).toEqual([[1]]);
  });
}

test('Сбой публикации ревизии отменяет и вставку, и удаление', () => {
  const first = apply([0]);
  db.run("CREATE TRIGGER stop BEFORE UPDATE ON hermes_state BEGIN SELECT RAISE(IGNORE); END");
  expect(() => apply([1])).toThrow();
  expect(() => hermesImport(db,{action:'rollback',id:first[0].id,digest:first[0].digest})).toThrow();
  expect(list()).toEqual(first);
});

test('Секреты блокируются даже вне выбора, ошибки не отражают ввод', () => {
  for (const secret of ['glpat-', 'pwd=', 'пароль от сайта: ', 'пароль:','Authorization: Bearer','api_key=', 'sk-', 'github_pat_', 'токен доступа:', '-----BEGIN PRIVATE KEY-----', 'ｐａｓｓｗｏｒｄ=', 'secret=', 'coo\u200bkie:']) {
    const marker = 'syntheticmarker123456789';
    const raw = pack(items[0], {...items[1],text:secret+marker});
    for (const value of [raw, 'invalid'+marker]) {
      let message = '';
      try { preview([0],value); } catch (e) { message = String(e); }
      expect(message).not.toBe('');
      expect(message).not.toContain(marker);
    }
  }
  expect(list()).toEqual([]);
});

test('Размеры в байтах, неверные типы и ключи', () => {
  for (const raw of [source.padEnd(524289),pack({...items[0],text:'я'.repeat(32769)}),
    pack(...Array(129).fill(items[0])), pack(items[1],items[1]),pack({...items[2],role:'system'}),
    pack({...items[4],name:'../bad'}),pack({...items[0],extra:true}),pack({...items[1],text:'a\0b'})]) {
    expect(() => preview([],raw)).toThrow();
  }
  for (const input of [null,{},'list',{action:'erase'},{action:'preview',source:1}]) {
    expect(() => hermesImport(db,input)).toThrow();
  }
});

test('Превышение общего лимита откатывает последнюю транзакцию', () => {
  const indices = [0,1,2,3,4,5,6];
  const messages = (start:number) => pack(...indices.map(i => ({
    ...items[2], position:start+i, text:'a'.repeat(65536),
  })));
  for (const start of [1,8,15,22]) apply(indices,messages(start));
  expect(() => apply(indices,messages(29))).toThrow('размер');
  expect(list()).toHaveLength(4);
});

test('На пустой схеме Host архив не создаёт сессий, сообщений и результатов recall', () => {
  const host = openDatabase(':memory:');
  try {
    const input = {source, selected:[0,1,2,3,4]};
    const {preview} = hermesImport(host,{action:'preview', ...input});
    const result = hermesImport(host,{action:'apply',...input,digest:preview!.digest});
    expect(result.batches[0].count).toBe(5);
    expect(host.query('SELECT count(*) FROM sessions').values()).toEqual([[0]]);
    expect(host.query('SELECT count(*) FROM events').values()).toEqual([[0]]);
    expect(host.query('SELECT count(*) FROM message_search').values()).toEqual([[0]]);
    expect(recall(host,1,'Лира')).toEqual([]);
  } finally { host.close(); }
});

for (const sql of ['DELETE FROM hermes_batches', "UPDATE hermes_state SET revision='other'"]) {
  test('Прямая подмена останавливает выдачу: '+sql, () => {
    apply([1]);
    db.run(sql);
    expect(list).toThrow('повреждён');
    expect(() => preview([2])).toThrow('повреждён');
  });
}

test('Повтор одного поля не должен скрывать значение при разборе JSON', () => {
  const ambiguous = source.replace('"kind":"USER.md"', '"kind":"MEMORY.md","kind":"USER.md"');
  expect(() => preview([0],ambiguous)).toThrow();
});
