import { expect, spyOn, test } from 'bun:test';
import fs, { chmodSync, existsSync, symlinkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coolAC } from './fast-cli';
import { installTestAC } from './test-fixtures/fast-ac';

function fixture(body?:string) {
  const dir = mkdtempSync(join(tmpdir(),'ac-'));
  const log = join(dir,'calls');
  const path = body ? join(dir,'ac ; false.ts') : installTestAC(dir);
  if (body) writeFileSync(path,`#!${process.execPath}
import { appendFileSync } from 'node:fs';
const [op,...extra] = Bun.argv.slice(2);
appendFileSync(import.meta.dir+'/calls',op+'\\n');
if (extra.length) process.exit(1);
const state = {power:true, mode:'cool', observedAt:Date.now()};
${body}
`, {mode:0o700});
  const stop = new AbortController();
  return {dir,path,stop,
    run:(authorized=()=>true) => coolAC(path,stop.signal,authorized),
    calls:()=>existsSync(log) ? readFileSync(log,'utf8').trim().split('\n') : [],
    [Symbol.dispose]() { stop.abort(); rmSync(dir,{recursive:true,force:true}); },
  };
}

test('Эмулятор сохраняет охлаждение между двумя запусками',async()=>{
  using ac = fixture();
  expect(await ac.run()).toBe(true);
  expect(readFileSync(join(ac.dir,'cooling'),'utf8')).toBe('cool');
});

test('Путь передан буквально, аргументы фиксированы, окружение очищено',async()=>{
  using ac = fixture(`
if (process.env.AC_TEST_MARK || process.env.PATH!=='/usr/bin:/bin' || !process.env.HOME) process.exit(1);
console.error('synthetic diagnostic');
if (op==='status') console.log(JSON.stringify(state));`);
  const previous = process.env.AC_TEST_MARK;
  process.env.AC_TEST_MARK = 'synthetic';
  try {
    expect(await ac.run()).toBe(true);
    expect(ac.calls()).toEqual(['cool','status']);
  } finally {
    if (previous===undefined) delete process.env.AC_TEST_MARK;
    else process.env.AC_TEST_MARK = previous;
  }
});

test('Некорректный путь или отказ до запуска не создают процесс',async()=>{
  using ac = fixture('process.exit(1)');
  for (const path of ['relative', ac.path+'\0extra', join(ac.dir,'missing')])
    expect(await coolAC(path,ac.stop.signal,()=>true)).toBe(false);
  expect(await ac.run(()=>false)).toBe(false);
  expect(await ac.run(()=>{throw Error()})).toBe(false);
  ac.stop.abort();
  expect(await ac.run()).toBe(false);
  expect(ac.calls()).toEqual([]);
});

test('Ссылка, каталог, отсутствие исполнения или запись для группы и остальных блокируют cool',async()=>{
  using ac = fixture("if(op==='status') console.log(JSON.stringify(state))");
  const link = join(ac.dir,'link');
  symlinkSync(ac.path,link);
  for (const path of [link,ac.dir])
    expect(await coolAC(path,ac.stop.signal,()=>true)).toBe(false);
  for (const mode of [0o600,0o720,0o702]) {
    chmodSync(ac.path,mode);
    expect(await ac.run()).toBe(false);
  }
  expect(ac.calls()).toEqual([]);
});

test('Исполняемый файл root разрешён, чужого владельца — нет',async()=>{
  using ac = fixture("if(op==='status') console.log(JSON.stringify(state))");
  chmodSync(ac.path,0o755);
  const file = fs.lstatSync(ac.path);
  const stat = spyOn(fs,'lstatSync');
  try {
    stat.mockReturnValue(Object.assign(file,{uid:file.uid+1}));
    expect(await ac.run()).toBe(false);
    expect(ac.calls()).toEqual([]);
    stat.mockReturnValue(Object.assign(file,{uid:0}));
    expect(await ac.run()).toBe(true);
    expect(ac.calls()).toEqual(['cool','status']);
  } finally { stat.mockRestore(); }
});

test('Утрата доверия к программе после cool блокирует запуск status',async()=>{
  using ac = fixture(`
import { chmodSync } from 'node:fs';
if (op==='cool') chmodSync(import.meta.path,0o770);
else console.log(JSON.stringify(state));`);
  expect(await ac.run()).toBe(false);
  expect(ac.calls()).toEqual(['cool']);
});

test('После ошибки cool или отзыва права status не запускается',async()=>{
  for (const body of ['process.exit(1)', 'process.stdout.write("x".repeat(4097))']) {
    using ac = fixture(body);
    expect(await ac.run()).toBe(false);
    expect(ac.calls()).toEqual(['cool']);
  }
  using ac = fixture('process.exit(0)');
  expect(await ac.run(()=>!ac.calls().length)).toBe(false);
  expect(ac.calls()).toEqual(['cool']);
});

test('Отказ после чтения статуса исключает подтверждение',async()=>{
  using ac = fixture("if(op==='status') console.log(JSON.stringify(state))");
  expect(await ac.run(()=>!ac.calls().includes('status'))).toBe(false);
  expect(ac.calls()).toEqual(['cool','status']);
});

test('Ложный, старый, повреждённый или неоднозначный статус не подтверждает команду',async()=>{
  for (const body of [
    'state.power=false', 'state.power=1', 'state.mode="auto"', 'state.observedAt=Date.now()-1000',
    'state.observedAt+=10000', 'state.observedAt+=0.1', 'delete state.observedAt',
    'console.log(JSON.stringify(state))', 'process.stdout.write(" ".repeat(4096))',
    'process.stdout.write(Buffer.from([255]))', 'process.exit(0)', 'process.exitCode=1',
  ]) {
    using ac = fixture("if(op==='status'){"+body+";console.log(JSON.stringify(state))}");
    expect(await ac.run(),body).toBe(false);
    expect(ac.calls()).toEqual(['cool','status']);
  }
},15000);

test('Показание может устареть, пока CLI завершает работу',async()=>{
  using ac = fixture("if(op==='status'){ console.log(JSON.stringify(state)); await Bun.sleep(3100) }");
  expect(await ac.run()).toBe(false);
  expect(ac.calls()).toEqual(['cool','status']);
},7000);

test('Отмена завершает работающий процесс на каждом этапе',async()=>{
  for (const op of ['cool','status']) {
    using ac = fixture("if(op==='"+op+"') await Bun.sleep(20000)");
    const result = ac.run();
    const deadline = performance.now() + 2000;
    while (!ac.calls().includes(op) && performance.now()<deadline) await Bun.sleep(5);
    ac.stop.abort();
    expect(await result).toBe(false);
    expect(ac.calls().at(-1)).toBe(op);
  }
});

test('Тайм-аут действует и после закрытия stdout',async()=>{
  using ac = fixture("import {closeSync} from 'node:fs'; closeSync(1); await Bun.sleep(20000)");
  expect(await ac.run()).toBe(false);
  expect(ac.calls()).toEqual(['cool']);
},12000);
