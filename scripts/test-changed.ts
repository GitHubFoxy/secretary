import { readlinkSync, lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { missedRegression, pilot } from './test-pilot';

function git(...args: string[]) {
  const result = Bun.spawnSync(['git', ...args], {maxBuffer: 64 * 1024 * 1024});
  if (!result.success) throw Error('Git: ' + args[0]);
  return result.stdout.toString();
}

type Tree = Map<string, string>;
const source = /^web\/browser-tests\/.*\.svelte$|^(server|web\/(?:src|public|android))\/.*\.(?:ts|js|svelte)$|^scripts\/user-todo-backlog\.ts$/;
const testFile = /(?:\.test|\.spec|_test)\.[jt]s$/;
const docs = /^(?:docs\/.*|README|AGENTS|CLAUDE|GLOSSARY)\.md$/;
const infrastructure = /(?:^|\/)(?:[^/]*\.config\.|bunfig\.|test-fixtures\/)|^server\/protocol\//;

function snapshot() {
  const files: Tree = new Map();
  files.set('', git('rev-parse', 'HEAD') + git('ls-files', '--stage', '-z'));
  const names = git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0');
  for (const name of names.sort()) {
    if (!name) continue;
    const stat = lstatSync(name, {throwIfNoEntry:false});
    if (!stat) continue;
    if (stat.isSymbolicLink() && name === 'CLAUDE.md') { files.set(name, readlinkSync(name)); continue; }
    if (!stat.isFile()) throw Error('Особый тип файла: ' + name);
    const bytes = readFileSync(name);
    files.set(name, source.test(name) ? bytes.toString() : Bun.SHA256.hash(bytes, 'hex'));
  }
  return files;
}

function original(base: string): Tree {
  const entries = git('ls-tree', '-rz', base, '--', 'server', 'web', 'scripts').split('\0')
    .map(line => [line.slice(line.indexOf('\t') + 1), line.split(' ')[2]?.split('\t')[0]])
    .filter(([name]) => source.test(name));
  const result = Bun.spawnSync(['git', 'cat-file', '--batch'], {
    stdin: Buffer.from(entries.map(([, id]) => id + '\n').join('')), maxBuffer: 64 * 1024 * 1024,
  });
  if (!result.success) throw Error('Не удалось прочитать базовое дерево');
  let offset = 0;
  const tree: Tree = new Map();
  for (const [name, id] of entries) {
    const end = result.stdout.indexOf(10, offset);
    const header = result.stdout.toString('utf8', offset, end).split(' ');
    if (header[0] !== id || header[1] !== 'blob') throw Error('Неполная база');
    const next = end + 1 + Number(header[2]);
    if (result.stdout[next] !== 10) throw Error('Неполный файл: ' + name);
    tree.set(name, result.stdout.toString('utf8', end + 1, next));
    offset = next + 1;
  }
  return tree;
}

const componentLoader = 'ssrLoadModule(`/src/components/${name}.svelte`)';
const parser = new Bun.Transpiler({loader: 'ts'});
function imports(name: string, text: string) {
  const code = name.endsWith('.svelte')
    ? [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]).join('\n')
    : text;
  const unknown = /\b(?:import|require|ssrLoadModule)\s*\(\s*(?!\s*['"][^'"]+['"]\s*\))|import\.meta\.glob/;
  // read-sync embeds an absolute path in the child process source.
  const checked = code.replaceAll("import(${JSON.stringify(join(import.meta.dir, 'index.ts'))})", "import('./index.ts')")
    .replaceAll(componentLoader, "ssrLoadModule('components')");
  if (unknown.test(checked)) throw Error('Динамическая зависимость: ' + name);
  return parser.scan(code).imports.filter(Boolean).map(item => item.path);
}

export function select(before: Tree, now: Tree, changes: string[]) {
  const reasons = new Map<string, string>();
  const reverse = new Map<string, Set<string>>();
  function connect(dep: string, user: string) {
    if (!reverse.has(dep)) reverse.set(dep, new Set());
    reverse.get(dep)!.add(user);
  }
  for (const tree of [before, now]) {
    const names = [...tree.keys()].filter(name => source.test(name));
    const byName = new Map<string, string[]>();
    for (const name of names) {
      const key = basename(name);
      byName.set(key, [...byName.get(key) ?? [], name]);
    }
    for (const name of names) {
      const text = tree.get(name)!;
      for (const path of imports(name, text)) {
        if (path.startsWith('/') || path.startsWith('#') || path.startsWith('@/'))
          throw Error('Неизвестный путь: ' + path);
        if (!path.startsWith('.') || path.endsWith('.css')) continue;
        const stem = join(dirname(name), path.split('?')[0]);
        const matches = ['', '.ts', '.js', '/index.ts', '/index.js'].map(ext => stem + ext)
          .filter(file => tree.has(file));
        if (!matches.length) throw Error('Не найден импорт: ' + name + ' → ' + path);
        for (const dep of matches) connect(dep, name);
      }
      // Tests also pass filenames to subprocesses, Vite and filesystem APIs.
      for (const [key] of text.matchAll(/[\w.-]+\.(?:js|ts|svelte)\b/g)) {
        for (const file of byName.get(key) ?? []) connect(file, name);
      }
      if (text.includes(componentLoader)) {
        for (const file of names) if (file.startsWith('web/src/components/') && file.endsWith('.svelte')) connect(file, name);
      }
    }
  }
  for (const change of changes) {
    const queue = new Map([[change, change]]);
    let covered = false;
    for (const [name, chain] of queue) {
      if (now.has(name) && testFile.test(name)) {
        covered = true;
        reasons.set(name, chain);
      }
      for (const user of reverse.get(name) ?? []) {
        if (!queue.has(user)) queue.set(user, chain + ' → ' + user);
      }
    }
    if (!covered) throw Error('Нет связанных тестов: ' + change);
  }
  return reasons;
}

function plan(ref: string | undefined, now: Tree) {
  if (!ref || ref.startsWith('-')) throw Error('Нужна явная база --base');
  const bases = git('merge-base', '--all', 'HEAD', ref).trim().split('\n');
  if (bases.length !== 1 || !bases[0] || git('ls-files', '-u')) throw Error('Неоднозначная база или конфликт');
  const base = bases[0];
  const changed = new Set([
    ...git('diff', '--no-renames', '--name-only', '-z', base, '--').split('\0'),
    ...git('diff', '--cached', '--no-renames', '--name-only', '-z', base, '--').split('\0'),
    ...git('ls-files', '--others', '--exclude-standard', '-z').split('\0'),
  ].filter(name => name && !docs.test(name)));
  if (!changed.size) return new Map<string, string>();
  for (const name of changed) {
    if (name.startsWith('scripts/') || !source.test(name) || infrastructure.test(name)) throw Error('Общая или неизвестная область: ' + name);
  }
  return select(original(base), now, [...changed]);
}

function run(args: string[]) {
  if (args[0] === '--record' || args[0] === '--finish') return pilot(args);
  const started = performance.now();
  const dry = args.includes('--dry-run');
  const flags = args.filter(arg => arg !== '--dry-run');
  if (flags.length && (flags.length > 2 || flags[0] !== '--base')) throw Error('Ожидается --base REF [--dry-run]');
  let now: Tree | undefined;
  let target: string | undefined;
  let selected: Map<string, string> | undefined;
  try {
    now = snapshot();
    if (missedRegression()) throw Error('В пилоте обнаружен пропуск');
    if (flags[1] && !flags[1].startsWith('-')) target = git('rev-parse', '--verify', flags[1] + '^{commit}').trim();
    selected = plan(target, now);
  } catch (error) {
    console.log('Полная проверка:', String(error));
  }
  const commands: string[][] = [];
  if (!selected) commands.push(['run', 'verify']);
  else {
    if (!selected.size) console.log('Нет изменений кода');
    for (const reason of selected.values()) console.log(reason);
    for (const group of ['server', 'web']) {
      const paths = [...selected.keys()].filter(path => path.startsWith(group + '/')).map(path => './' + path.slice(group.length + 1));
      if (paths.length) commands.push(['test', '--cwd', group, ...group === 'server' ? ['--timeout', '10000'] : [], ...paths]);
    }
  }
  for (const command of commands) {
    console.log('bun', ...command);
    if (!dry) {
      const result = Bun.spawnSync([process.execPath, ...command], {stdout:'inherit', stderr:'inherit'});
      if (!result.success) { process.exitCode = result.exitCode || 1; break; }
    }
  }
  if ((now && !Bun.deepEquals(now, snapshot())) ||
      (target && target !== git('rev-parse', '--verify', flags[1] + '^{commit}').trim())) throw Error('Дерево изменилось, результат устарел');
  console.log('мс:', Math.ceil(performance.now() - started));
}
if (import.meta.main) run(process.argv.slice(2));
