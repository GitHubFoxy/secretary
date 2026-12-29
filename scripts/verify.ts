import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testFile } from './test-changed';

// Bun 1.3.5 не умеет делить набор между процессами. Порядок внутри файла сохраняем.
function serverGroups() {
  const files = Array.from(new Bun.Glob('**/*').scanSync({cwd:'server', dot:true}))
    .filter(path => !path.split('/').includes('node_modules') && testFile.test(path)).sort();
  if (!files.length) throw Error('Не найдены тесты server');
  const groups: string[][] = [[], [], [], []];
  let index = 0;
  for (const file of files) {
    // По замерам CI эти три файла занимают почти половину серверного прогона.
    if (file === 'session.test.ts') groups[0].push('./' + file);
    else if (file === 'mcp.test.ts' || file === 'node-agent.test.ts') groups[1].push('./' + file);
    else groups[2 + index++ % 2].push('./' + file);
  }
  return groups.filter(group => group.length);
}

async function check(name: string, args: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'verify-'));
  const start = performance.now();
  try {
    console.log('Запуск:', name);
    const { PATH, LANG, TZ, CI, JOB_ISOLATION_TEST, SECRETARY_TEST_LOCAL_AUDIO } = process.env;
    const child = Bun.spawn([process.execPath, ...args], {
      env: {
        PATH, LANG, TZ, CI, JOB_ISOLATION_TEST, SECRETARY_TEST_LOCAL_AUDIO,
        HOME: home, TMPDIR: home, TMP: home, TEMP: home, USERPROFILE: home,
        ...(JOB_ISOLATION_TEST === '1' && {XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR}),
      },
      stdout: 'pipe', stderr: 'pipe',
    });
    const [code, output, errors] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    console.log(name, Math.round(performance.now() - start), 'мс');
    process.stdout.write(output);
    process.stderr.write(errors);
    return code === 0;
  } finally {
    rmSync(home, {recursive:true, force:true});
  }
}

const mode = process.argv[2] ?? 'verify';
if (!['verify','test','server'].includes(mode)) throw Error('Ожидается verify, test или server');
const jobs = serverGroups().map((files, i) =>
  check('server ' + (i + 1), ['test', '--cwd', 'server', '--timeout', '10000', ...files]));
if (mode !== 'server') jobs.push(check('web', ['run', 'test:web']));
if (mode === 'verify') jobs.push(check('build', ['run', 'check:build']));
for (const result of await Promise.allSettled(jobs)) {
  if (result.status === 'rejected') console.error(result.reason);
  if (result.status === 'rejected' || !result.value) process.exitCode = 1;
}
