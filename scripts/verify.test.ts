import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('verify запускает каждый файл один раз, ждёт остальные группы после ошибки и убирает HOME', () => {
  const root = mkdtempSync(join(tmpdir(), 'verify-test-'));
  try {
    mkdirSync(join(root, 'server/nested'), {recursive:true});
    writeFileSync(join(root, 'server/.env'), 'PRIVATE_FIXTURE=dotenv');
    const files = ['session.test.ts', 'mcp.test.ts', 'node-agent.test.ts', 'nested/x_spec.js', 'y.spec.ts'];
    for (const file of files) {
      writeFileSync(join(root, 'server', file), `
        import { test } from 'bun:test';
        test('fixture', () => {
          console.log('ran', '${file}', process.env.HOME, process.env.TMPDIR);
          if (process.env.PRIVATE_FIXTURE) throw Error('env leak');
          if (require('node:fs').existsSync('./fail') && '${file}' === 'nested/x_spec.js') throw Error('fixture-error');
        });
      `);
    }
    writeFileSync(join(root, 'package.json'), JSON.stringify({scripts:{
      'test:web':'echo web-check', 'check:build':'echo build-check',
    }}));
    const selected = Bun.spawnSync([process.execPath, join(import.meta.dir, 'verify.ts'), 'server', './mcp.test.ts'], {cwd:root});
    expect(selected.exitCode).toBe(0);
    expect(selected.stdout.toString()).toContain('ran mcp.test.ts');
    expect(selected.stdout.toString()).not.toContain('session.test.ts');
    for (const fail of [false, true]) {
      if (fail) writeFileSync(join(root, 'server/fail'), '');
      const result = Bun.spawnSync([process.execPath, join(import.meta.dir, 'verify.ts')], {
        cwd:root, env:{...process.env, PRIVATE_FIXTURE:'private'},
      });
      const output = result.stdout.toString();
      expect(result.exitCode).toBe(fail ? 1 : 0);
      if (fail) expect(result.stderr.toString()).toContain('fixture-error');
      expect(output).toContain('web-check');
      expect(output).toContain('build-check');
      const rows = [...output.matchAll(/^ran (\S+) (\S+) (\S+)$/gm)];
      expect(rows.map(row => row[1]).sort()).toEqual(files.toSorted());
      expect(new Set(rows.map(row => row[2])).size).toBe(4);
      for (const [, , home, tmp] of rows) {
        expect(home).not.toBe(tmp);
        expect(existsSync(tmp)).toBe(false);
        expect(existsSync(home)).toBe(false);
      }
    }
  } finally {
    rmSync(root, {recursive:true, force:true});
  }
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test.skipIf(process.platform !== 'linux')(signal + ' останавливает сироту setsid и удаляет временные каталоги', async () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-stop-'));
    try {
      mkdirSync(join(root, 'server'));
      writeFileSync(join(root, 'server/wait.test.ts'), `
        import { test } from 'bun:test';
        test('wait', async () => {
          // Отдельная группа держит stderr открытым, пока её не остановит verify.
          await Bun.spawn(['setsid', 'sh', '-c', "trap '' INT TERM; sleep 10 &"], {stderr:'inherit'}).exited;
          await Bun.write('ready.tmp', process.env.TMPDIR);
          require('node:fs').renameSync('ready.tmp', 'ready');
          await Bun.sleep(20000);
        });
      `);
      const child = Bun.spawn([process.execPath, join(import.meta.dir, 'verify.ts'), 'server'], {cwd:root});
      const ready = join(root, 'server/ready');
      try {
        while (!existsSync(ready) && child.exitCode === null) await Bun.sleep(10);
        const dir = await Bun.file(ready).text();
        process.kill(child.pid, signal);
        expect(await child.exited).toBe(signal === 'SIGINT' ? 130 : 143);
        expect(dir.length).toBeGreaterThan(0);
        expect(existsSync(dir)).toBe(false);
      } finally {
        if (child.exitCode === null) child.kill();
      }
    } finally {
      rmSync(root, {recursive:true, force:true});
    }
  });
}
