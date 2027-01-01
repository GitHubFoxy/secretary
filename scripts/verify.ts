import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testFile } from './test-changed';

// Bun 1.3.5 не умеет делить набор между процессами. Порядок внутри файла сохраняем.
function serverGroups() {
  const files = Array.from(new Bun.Glob('**/*').scanSync({cwd:'server', dot:true}))
    .filter(path => !path.split('/').includes('node_modules') && testFile.test(path)).sort();
  if (!files.length) throw Error('Не найдены тесты server');
  const groups: string[][] = [[], [], [], []];
  const slow = new Map([
    ['session.test.ts', 0],
    ['mcp.test.ts', 1], ['node-agent.test.ts', 1], ['summary-pilot.test.ts', 1],
    ['gemini-dispatch.test.ts', 2],
  ]);
  let index = 0;
  for (const file of files) {
    const group = slow.get(file) ?? (2 + index++ % 2);
    groups[group].push('./' + file);
  }
  return groups.filter(group => group.length);
}

const active = new Set<Bun.Subprocess>();
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    process.exitCode = signal === 'SIGINT' ? 130 : 143;
    for (const child of active) {
      if (process.platform !== 'darwin') child.kill('SIGTERM');
      else {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
    }
  });
}

async function check(name: string, args: string[]) {
  const temp = mkdtempSync(join(tmpdir(), 'verify-'));
  const start = performance.now();
  try {
    const home = join(temp, 'home');
    mkdirSync(home);
    console.log('Запуск:', name);
    const { PATH, LANG, TZ, CI, JOB_ISOLATION_TEST, SECRETARY_TEST_LOCAL_AUDIO } = process.env;
    const supervisor = process.platform === 'linux'
      ? ['python3', '-I', join(import.meta.dir, 'test-process.py')] : [];
    const child = Bun.spawn([...supervisor, process.execPath, '--no-env-file', ...args], {
      detached: process.platform !== 'win32',
      env: {
        PATH, LANG, TZ, CI, JOB_ISOLATION_TEST, SECRETARY_TEST_LOCAL_AUDIO,
        HOME: home, TMPDIR: temp, TMP: temp, TEMP: temp, USERPROFILE: home,
        ...(JOB_ISOLATION_TEST === '1' && {XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR}),
      },
      stdout: 'pipe', stderr: 'pipe',
    });
    active.add(child);
    const [code, output, errors] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    active.delete(child);
    console.log(name, Math.round(performance.now() - start), 'мс');
    process.stdout.write(output);
    process.stderr.write(errors);
    return code === 0;
  } finally {
    rmSync(temp, {recursive:true, force:true});
  }
}

const mode = process.argv[2] ?? 'verify';
if (!['verify','test','server'].includes(mode)) throw Error('Ожидается verify, test или server');
const args = process.argv.slice(3);
const groups = mode === 'server' && args.length ? [args] : serverGroups();
const jobs = groups.map((files, i) =>
  check('server ' + (i + 1), ['test', '--cwd', 'server', '--timeout', '10000', ...files]));
if (mode !== 'server') jobs.push(check('web', ['run', 'test:web']));
if (mode === 'verify') jobs.push(check('build', ['run', 'check:build']));
for (const result of await Promise.allSettled(jobs)) {
  if (result.status === 'rejected') console.error(result.reason);
  if (result.status === 'rejected' || !result.value) process.exitCode ||= 1;
}
