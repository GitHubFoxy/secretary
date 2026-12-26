import {expect, test} from 'bun:test';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync, renameSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {select} from './test-changed';
import {report} from './test-pilot';

function fixture(check: (write:(path:string,text:string)=>void, run:(...args:string[])=>ReturnType<typeof invoke>, root:string)=>void) {
  const root = mkdtempSync(join(tmpdir(), 'changed-'));
  function invoke(...cmd:string[]) {
    const result = Bun.spawnSync(cmd, {cwd:root,env:{...process.env,HOME:root,GIT_CONFIG_NOSYSTEM:'1'}});
    return {code:result.exitCode, text:result.stdout.toString()+result.stderr.toString()};
  }
  function write(path:string,text:string) {
    writeFileSync(join(root,path),text);
  }
  try {
    mkdirSync(join(root,'server'));
    mkdirSync(join(root,'web/src'),{recursive:true});
    write('server/a.ts','export const a=1');
    write('web/src/b.js',"export {a} from '../../server/a'");
    write('web/src/b.test.js',"import {expect,test} from 'bun:test'; import {a} from './b'; test('red-example',()=>expect(a).toBe(1))");
    write('server/unrelated.test.ts',"import {test} from 'bun:test'; test('unrelated',()=>{})");
    for (const args of [['init','-q'],['add','.'],['-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','base']])
      expect(invoke('git',...args).code).toBe(0);
    check(write,(...args) => invoke(process.execPath,join(import.meta.dir,'test-changed.ts'),...args),root);
  } finally { rmSync(root,{recursive:true,force:true}); }
}

test('cross-group transitive regression fails in selected and full fixture, then passes',()=>fixture((write,run,root)=>{
  for (const a of [2,1]) {
    write('server/a.ts','export const a='+a+';');
    const chosen = run('--base','HEAD');
    const all = Bun.spawnSync([process.execPath,'test'],{cwd:root});
    expect(chosen.text).toContain('red-example');
    expect(chosen.text).not.toContain('unrelated');
    expect(all.stderr.toString()).toContain('red-example');
    expect(chosen.code).toBe(a===2 ? 1 : 0);
    expect(chosen.code).toBe(all.exitCode);
  }
}));

test('unknown base, untracked test, fixture and docs',()=>fixture((write,run)=>{
  expect(run('--dry-run').text).toContain('bun run verify');
  const plan = () => run('--base','HEAD','--dry-run').text;
  write('README.md','docs');
  expect(plan()).toContain('Нет изменений');
  write('server/new.test.ts',"import {test} from 'bun:test'; test('new',()=>{})");
  expect(plan()).toContain('./new.test.ts');
  expect(run('--base','HEAD').text).toContain('(pass) new');
  write('bun.lock','');
  expect(plan()).toContain('bun run verify');
}));

test('old edges survive rename, new dynamic imports force full verification',()=>fixture((write,run,root)=>{
  renameSync(join(root,'server/a.ts'),join(root,'server/c.ts'));
  write('web/src/b.js',"export {a} from '../../server/c'");
  const plan = () => run('--base','HEAD','--dry-run').text;
  expect(plan()).toContain('./src/b.test.js');
  write('web/src/b.js','export const a=import(variable)');
  expect(plan()).toContain('bun run verify');
}));

test('component loader, child process and uncovered change',()=>{
  const tree = new Map([
    ['web/src/components/A.svelte','<script>import "./b.js"</script>'],
    ['web/src/components/b.js',''],
    ['web/src/render.test.js','vite.ssrLoadModule(`/src/components/${name}.svelte`)'],
    ['server/index.ts',''],
    ['server/http.test.ts',"spawn(['bun','index.ts'])"],
  ]);
  expect([...select(tree,tree,['web/src/components/b.js','server/index.ts']).keys()])
    .toEqual(['web/src/render.test.js','server/http.test.ts']);
  expect(()=>select(tree,tree,['server/unknown.ts'])).toThrow('Нет связанных');
});

test('manual pilot accepts only fixed fields, halts on miss, deletes raw pairs',()=>fixture((_,run,root)=>{
  const args = ['--record','module','100','10','200'];
  expect(run(...args,'secret').code).not.toBe(0);
  expect(run(...args,'miss').code).toBe(0);
  expect(run(...args,'ok').code).not.toBe(0);
  expect(run('--base','HEAD','--dry-run').text).toContain('bun run verify');
  expect(run('--finish').text).toContain('module');
  expect(existsSync(join(root,'.git/test-changed-pilot.json'))).toBe(false);
  const pair = {kind:'module',previous:100,selected:10,full:200,missed:false};
  expect(report(Array(9).fill(pair))[1].x10).toBe(false);
  expect(report(Array(10).fill(pair))[1]).toMatchObject({x10:true,savedPercent:90,fullRatio:20});
}));

test('result becomes stale when a test changes a source file',()=>fixture((write,run)=>{
  write('server/stale.test.ts',`import {test} from 'bun:test';
    test('edit',()=>require('fs').writeFileSync('a.ts','changed'))`);
  const result = run('--base','HEAD');
  expect(result.text).toContain('результат устарел');
  expect(result.code).not.toBe(0);
}));

test('pilot caps both age and number of pairs without running any tests',()=>fixture((write,run)=>{
  for (const [start,n] of [[0,0],[Date.now(),100]]) {
    write('.git/test-changed-pilot.json',JSON.stringify({start,pairs:Array(n).fill({})}));
    expect(run('--record','test','30','10','100','ok').text).toContain('Пилот остановлен');
  }
}));

test('staged changes remain visible even after restoring the working copy',()=>fixture((write,run,root)=>{
  write('server/a.ts','export const a=2');
  expect(Bun.spawnSync(['git','add','server/a.ts'],{cwd:root}).success).toBe(true);
  write('server/a.ts','export const a=1');
  expect(run('--dry-run','--base','HEAD').text).toContain('./src/b.test.js');
}));
