import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { secretaryFolder } from './config';

const release = 'https://cdimage.ubuntu.com/ubuntu-base/releases/24.04/release/';
const image = 'ubuntu-base-24.04.5-base-amd64.tar.gz';
// SHA256SUMS в каталоге выпуска Ubuntu Base. Не загружаем контрольную сумму вместе с образом.
export function verifyUbuntu(bytes: Uint8Array) {
  if (new Bun.CryptoHasher('sha256').update(bytes).digest('hex') !==
      'e77b6f10c2590cef872b33ee9f635a0e3fd1f57fb074c0e52b5c7f56147a0c86')
    throw Error('Образ Ubuntu не прошёл проверку SHA-256');
}

async function download(path: string) {
  const response = await fetch(release + image, { redirect:'error', signal:AbortSignal.timeout(600_000) });
  if (!response.ok) throw Error(`Не удалось скачать Ubuntu (HTTP ${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  verifyUbuntu(bytes);
  writeFileSync(path, bytes, {flag:'wx'});
}

const setup = `set -eu
cat >/etc/wsl.conf <<'WSL'
[automount]
enabled=false
mountFsTab=false
[interop]
enabled=false
appendWindowsPath=false
WSL
id secretary >/dev/null 2>&1 || useradd -m -s /bin/bash secretary
install -d -o secretary -g secretary /workspace
export DEBIAN_FRONTEND=noninteractive
apt-get update -o Acquire::Retries=2
apt-get install -y --no-install-recommends curl ca-certificates procps
`;

const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe');

// wsl.exe печатает служебные сообщения в UTF-16LE, вывод Linux остаётся в UTF-8.
async function output(stream: ReadableStream<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  let remaining = 128 * 1024;
  for await (const chunk of stream) {
    if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
    remaining -= chunk.length;
  }
  const bytes = Buffer.concat(chunks);
  return bytes.toString(bytes.includes(0) ? 'utf16le' : 'utf8').trim();
}

async function wsl(args: string[], script?: string, signal = AbortSignal.timeout(600_000)) {
  signal.throwIfAborted();
  const child = Bun.spawn([executable, ...args], {
    stdin: script === undefined ? 'ignore' : Buffer.from(script+'\n'),
    stdout:'pipe', stderr:'pipe', windowsHide:true, signal,
  });
  const [code, out, err] = await Promise.all([child.exited, output(child.stdout), output(child.stderr)]);
  signal.throwIfAborted();
  if (code !== 0) throw Error((err || out || `Ошибка WSL (${code})`).slice(-1024));
  return [out,err].filter(Boolean).join('\n');
}

// Без процесса WSL может остановить дистрибутив до истечения таймера Secretary.
// При выходе Node Windows закрывает канал, и cat получает EOF.
function keepAlive(args: string[]) {
  return Bun.spawn([executable, ...args, '/bin/cat'], {
    stdin:'pipe', stdout:'ignore', stderr:'ignore', windowsHide:true,
  });
}

export function wslMachine(root: string, run = wsl, getImage = download, hold: (args:string[]) => ReturnType<typeof keepAlive> | void = keepAlive) {
  const owner = join(root, 'distribution');
  const ready = join(root, 'configured');
  let alive: ReturnType<typeof keepAlive> | void;
  function distribution() {
    const name = readFileSync(owner,'utf8');
    if (!/^Secretary-[a-f0-9]{32}$/.test(name)) throw Error('Повреждено имя WSL-машины Secretary');
    return name;
  }
  function guest(name: string) {
    return ['--distribution', name, '--user', 'secretary', '--cd', '/home/secretary', '--exec'];
  }
  return {
    async start() {
      try { await run(['--version']); }
      catch {
        try { await run(['--install','--no-distribution']); }
        catch { throw Error('Разрешите установку WSL 2 в Windows. Если требуется, запустите wsl --install --no-distribution от администратора и перезагрузите компьютер.'); }
        throw Error('Перезагрузите Windows для завершения установки WSL 2 и повторите запуск.');
      }
      mkdirSync(root, {recursive:true});
      const fresh = !existsSync(owner);
      if (fresh) writeFileSync(owner, 'Secretary-' + crypto.randomUUID().replaceAll('-',''), {flag:'wx'});
      const name = distribution();
      if (!existsSync(ready)) {
        const present = !fresh && existsSync(join(root,'disk')) && (await run(['--list','--quiet'])).split(/\s+/).includes(name);
        if (!present) {
          const path = join(root, crypto.randomUUID()+'.tar.gz');
          try {
            await getImage(path);
            await run(['--import', name, join(root,'disk'), path, '--version','2']);
          } finally { rmSync(path, {force:true}); }
        }
        try { await run(['--distribution',name,'--user','root','--cd','/','--exec','/bin/bash','-s'],setup); }
        finally { await run(['--terminate',name]); }
        writeFileSync(ready,'1');
      }
      // Проверка после перезапуска: wsl.conf читается только при старте дистрибутива.
      await run([...guest(name),'/bin/bash','-s'],
        'test -w /workspace && test ! -e /mnt/c/Windows && test -z "$WSL_INTEROP" && command -v ps && command -v curl || { echo "Проверьте доступ к /workspace, настройки изоляции WSL, ps и curl"; exit 1; }');
      if (!alive || alive.exitCode !== null) alive = hold(guest(name));
    },
    async stop() {
      // Первичная настройка может оборваться после импорта, до записи configured.
      if (!existsSync(owner) && !existsSync(ready)) return;
      const name = distribution();
      const running = async () => (await run(['--list','--running','--quiet'])).split(/\r?\n/).some(line => line.trim() === name);
      if (await running()) {
        await run(['--terminate',name]);
        if (await running()) throw Error('WSL не подтвердила остановку фоновой машины');
      }
      alive = undefined;
    },
    async exec(script: string, signal: AbortSignal) {
      if (!existsSync(ready)) throw Error('Сначала включите фоновую работу');
      return run([...guest(distribution()), '/bin/bash','-s'],script,signal);
    }
  };
}

export const windowsProvider = wslMachine(join(process.env.LOCALAPPDATA || secretaryFolder,'Secretary','WSL'));
