import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { secretaryFolder } from './config';

const release = '2.3.2';
const root = `${secretaryFolder}/vm`;
const home = `${root}/lima`;
const runtime = `${root}/runtime-${release}`;
const cli = `${runtime}/bin/limactl`;
const isMac = process.platform === 'darwin';
const environment = { ...process.env, LIMA_HOME: home };

// The bundled template pins each Alpine image by SHA-512. Do not inherit Lima's
// standard home-directory mount or forward guest services onto the user's Mac.
const template = `base:
- template:_images/alpine-3.23
vmType: ${isMac ? 'vz' : 'qemu'}
cpus: 2
memory: 2GiB
disk: 16GiB
mounts: []
containerd: {system: false, user: false}
ssh: {loadDotSSHPubKeys: false, forwardAgent: false}
propagateProxyEnv: false
portForwards:
- guestIP: 0.0.0.0
  guestIPMustBeZero: false
  proto: any
  ignore: true
`;

async function output(stream: ReadableStream<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  let remaining = 128 * 1024;
  for await (const chunk of stream) {
    if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
    remaining -= chunk.length;
  }
  return Buffer.concat(chunks).toString();
}

async function run(command: string[], signal: AbortSignal, script?: string) {
  signal.throwIfAborted();
  const child = Bun.spawn(command, {
    cwd: root, env: environment, signal,
    stdin: script === undefined ? 'ignore' : new Blob([script, '\n']),
    stdout: 'pipe', stderr: 'pipe',
  });
  const [code, out, err] = await Promise.all([
    child.exited, output(child.stdout), output(child.stderr)
  ]);
  signal.throwIfAborted();
  if (code !== 0) throw Error((err || out).trim().slice(-2000) || `Код выхода: ${code}`);
  return out + err;
}

async function install() {
  if (existsSync(cli)) return;
  const target = isMac ? 'Darwin-arm64' : 'Linux-x86_64';
  const digest = isMac
    ? '40fcf4757d218735382c25ac69b82eb6cff87e85f55eb476352372080d92cf51'
    : '3abeb717581deae347d8ef0ae3e27483ece12b21416000774f6865008dafe399';
  const url = `https://github.com/lima-vm/lima/releases/download/v${release}/lima-${release}-${target}.tar.gz`;
  const stage = mkdtempSync(`${root}/install-`);
  const archive = `${stage}/lima.tar.gz`;
  try {
    await run(['curl', '-fsSL', '--retry', '2', '-o', archive, url], AbortSignal.timeout(600_000));
    const hash = new Bun.CryptoHasher('sha256');
    for await (const chunk of Bun.file(archive).stream()) hash.update(chunk);
    if (hash.digest('hex') !== digest) throw Error('Контрольная сумма Lima не совпала');
    await run(['tar', '-xzf', archive, '-C', stage], AbortSignal.timeout(60_000));
    rmSync(archive);
    renameSync(stage, runtime);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function shell(folder: string, script: string, signal: AbortSignal) {
  return run([cli, 'shell', '-y', '--preserve-env=false', '--workdir', folder, 'vm', 'sh', '-s'], signal, script);
}

export const limaProvider = {
  async start() {
    if (!(isMac && process.arch === 'arm64' || process.platform === 'linux' && process.arch === 'x64'))
      throw Error('Требуется macOS на Apple Silicon или Linux x86_64');
    if (!isMac && !Bun.which('qemu-system-x86_64'))
      throw Error('Для фоновой работы установите QEMU x86_64 и прошивку UEFI (OVMF)');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    await install();
    const create = !existsSync(`${home}/vm/lima.yaml`);
    if (create) writeFileSync(`${root}/vm.yaml`, template);
    await run([cli, 'start', '-y', ...(create ? ['--name=vm', 'vm.yaml'] : ['vm'])], AbortSignal.timeout(900_000));
    await shell('/', `set -e
if ! command -v curl >/dev/null || ! command -v bash >/dev/null || ! ps --version >/dev/null 2>&1; then
  sudo apk add --no-cache curl bash procps-ng
fi
sudo mkdir -p /workspace
sudo chown "$(id -u):$(id -g)" /workspace
test -w /workspace`, AbortSignal.timeout(180_000));
  },
  async stop() {
    if (!existsSync(cli) || !existsSync(`${home}/vm/lima.yaml`)) return;
    const state = await run([cli,'list','--format','{{.Status}}','vm'], AbortSignal.timeout(30_000));
    if (state.trim() !== 'Stopped') await run([cli, 'stop', 'vm'], AbortSignal.timeout(180_000));
  },
  async exec(script: string, signal: AbortSignal) {
    return shell('/workspace', script, signal);
  }
};
