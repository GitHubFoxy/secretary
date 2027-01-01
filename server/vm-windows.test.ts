import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wslMachine, verifyUbuntu } from './vm-windows';

test('WSL: повреждённый или подменённый образ не принимается', () => {
  expect(() => verifyUbuntu(new Uint8Array([0x1f, 0x8b]))).toThrow('SHA-256');
});

test('WSL: один импорт, только свой дистрибутив, повторное пробуждение, запуск под обычным пользователем', async () => {
  const root = mkdtempSync(join(tmpdir(), 'секретарь wsl '));
  try {
    let owned = '', imports = 0, installs = 0, executions = 0;
    const stops: string[] = [];
    let running = false;
    async function run(args:string[], script?:string) {
      switch (args[0]) {
        case '--version': return 'WSL 2';
        case '--list': return ['Ubuntu', running ? owned : ''].join('\r\n');
        case '--import':
          imports++;
          owned = args[1];
          expect(args.slice(-2)).toEqual(['--version','2']);
          return '';
        case '--terminate': running = false; stops.push(args[1]); return '';
        case '--distribution':
          running = true;
          expect(args[1]).toBe(owned);
          if (args.includes('root')) {
            installs++;
            expect(script).toContain('/workspace');
            expect(script).toContain('appendWindowsPath=false');
          } else if (script === 'ps -ef') {
            executions++;
            expect(args).toContain('secretary');
            return 'guest process';
          }
          return '';
        default: throw Error('Непредусмотренная команда WSL');
      }
    }
    const create = () => wslMachine(root, run, async () => {}, () => {});
    const first = create();
    await first.stop();
    await first.start();
    expect(await first.exec('ps -ef', new AbortController().signal)).toBe('guest process');
    await first.stop();
    await create().start();
    expect([imports,installs,executions]).toEqual([1,1,1]);
    expect(stops).toEqual([owned,owned]);
    expect(owned).toMatch(/^Secretary-/);
  } finally { rmSync(root, {recursive:true, force:true}); }
});

test('WSL: после сбоя настройки остановка проверяет свой дистрибутив даже без configured', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsl-restart-'));
  try {
    let owned = '', running = true, attempts = 0;
    async function run(args:string[]) {
      if (args[0] === '--import') owned = args[1];
      if (args[0] === '--list') {
        expect(args).toEqual(['--list','--running','--quiet']);
        return running ? 'Ubuntu\r\n'+owned : 'Ubuntu';
      }
      if (args[0] === '--terminate') {
        expect(args[1]).toBe(owned);
        if (++attempts === 1) throw Error('terminate failed');
        if (attempts === 3) running = false;
      }
      return '';
    }
    const create = () => wslMachine(root,run,async () => {},() => {});
    await expect(create().start()).rejects.toThrow('terminate failed');
    await expect(create().stop()).rejects.toThrow('не подтвердила');
    await create().stop();
    await create().stop();
    expect(attempts).toBe(3);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('WSL: установка без лишнего дистрибутива просит перезагрузку до импорта', async () => {
  const commands: string[][] = [];
  const machine = wslMachine('unused', async args => {
    commands.push(args);
    if (args[0] === '--version') throw Error('WSL недоступна');
    return '';
  });
  await expect(machine.start()).rejects.toThrow('Перезагрузите Windows');
  expect(commands).toEqual([['--version'],['--install','--no-distribution']]);
});

test('WSL: неудачная загрузка не блокирует повторную установку, сбой настройки не оставляет доступ агенту',async () => {
  const root = mkdtempSync(join(tmpdir(),'wsl-'));
  const commands: string[][] = [];
  let downloads = 0;
  try {
    const machine = wslMachine(root,async args => {
      commands.push(args);
      if (args.includes('root')) throw Error('apt failed');
      return '';
    }, async () => {
      if (++downloads === 1) throw Error('offline');
    });
    await expect(machine.start()).rejects.toThrow('offline');
    await expect(machine.start()).rejects.toThrow('apt failed');
    await expect(machine.exec('ps',new AbortController().signal)).rejects.toThrow('Сначала');
    const imported = commands.find(c=>c[0]==='--import')!;
    expect(commands.at(-1)).toEqual(['--terminate', imported[1]]);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('Windows Node распознаёт встроенный Codex только при наличии CLI', async()=>{
  const { desktopCodexDir }=await import('./node-windows');
  const app='C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.12.0.0_x64__2p2nqsd0c76g0';
  expect(desktopCodexDir(app+'\r\n',path=>String(path)===join(app,'app','resources','codex.exe'))).toBe(join(app,'app','resources'));
  expect(desktopCodexDir(app,()=>false)).toBeUndefined();
  expect(desktopCodexDir(app+';C:\\other',()=>true)).toBeUndefined();
  expect(desktopCodexDir(app.replace('2p2nqsd0c76g0','other'),()=>true)).toBeUndefined();
});
