import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { selectHarnesses } from '../server/harnesses';

const label = 'ru.scrtrbot.secretary-node';
const xml = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export async function setup(action: string, home: string, env = process.env) {
  const parent = join(home, 'Library/Application Support');
  const root = join(parent, 'Secretary Connect');
  const agent = join(root, 'node-agent.ts');
  const plist = join(home, 'Library/LaunchAgents', label + '.plist');
  const entry = lstatSync(plist, { throwIfNoEntry: false });
  if (action === 'install') {
    if (lstatSync(root, { throwIfNoEntry: false }) || entry)
      throw Error('Установка или LaunchAgent уже существуют. Проверьте прежнее подключение.');
    mkdirSync(parent, { recursive: true });
    const stage = mkdtempSync(join(parent, '.connect-'));
    try {
      // Worker and MCP subprocess are resolved relative to import.meta.url at runtime.
      const result = await Bun.build({
        entrypoints: ['node-agent', 'node-permissions-worker', 'mcp-exec'].map(name =>
          join(import.meta.dir, '../server', name + '.ts')),
        target: 'bun', naming: '[name].ts', outdir: stage,
      });
      if (!result.success) throw Error('Сборка Node не удалась');
      renameSync(stage, root);
    } finally { rmSync(stage, { recursive: true, force: true }); }
    return 'Node установлена. Сопряжение и автозапуск не включались.';
  }
  const marker = '<!-- Secretary Connect v1 -->';
  if (action === 'login-off') {
    if (entry) {
      if (!entry.isFile() || !readFileSync(plist, 'utf8').includes(marker))
        throw Error('Неизвестный LaunchAgent. Файл сохранён.');
      unlinkSync(plist);
    }
    return 'Автозапуск отключён со следующего входа. Текущий процесс не остановлен.';
  }
  if (action !== 'login-on') throw Error('Укажите install, login-on или login-off');
  if (entry) throw Error('LaunchAgent уже существует');
  if (!existsSync(agent) || !lstatSync(join(home, '.secretary/node.json'), { throwIfNoEntry: false })?.isFile())
    throw Error('Сначала установите Node и завершите сопряжение');
  const tools = selectHarnesses(env.SECRETARY_HARNESSES ?? '').flatMap(name => {
    const file = Bun.which(name, { PATH: env.PATH });
    return file ? [{name, dir: dirname(file)}] : [];
  });
  if (!tools.length) throw Error('Не найден поддерживаемый CLI');
  const path = [...new Set([...tools.map(tool => tool.dir), dirname(process.execPath),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])];
  if (path.some(dir => !dir.startsWith('/') || dir.includes(':'))) throw Error('Нужны абсолютные пути CLI без двоеточий');
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
${marker}
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(agent)}</string><string>run</string></array>
<key>WorkingDirectory</key><string>${xml(root)}</string>
<key>EnvironmentVariables</key><dict>
<key>HOME</key><string>${xml(home)}</string>
<key>PATH</key><string>${xml(path.join(':'))}</string>
<key>SECRETARY_HARNESSES</key><string>${tools.map(tool => tool.name).join(',')}</string>
</dict>
<key>RunAtLoad</key><true/>
</dict></plist>
`;
  mkdirSync(dirname(plist), { recursive: true });
  const temp = plist + '.' + crypto.randomUUID();
  writeFileSync(temp, body, { flag: 'wx', mode: 0o600 });
  try { linkSync(temp, plist); } finally { unlinkSync(temp); }
  return 'Node запустится при следующем входе в macOS.';
}

if (import.meta.main) {
  try {
    if (process.platform !== 'darwin' || process.getuid?.() === 0) throw Error('Запустите от обычного пользователя macOS');
    if (Bun.argv.length !== 3) throw Error('Нужна одна команда без кода сопряжения');
    console.log(await setup(Bun.argv[2], homedir()));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
