import { BackgroundVM, supportedVM } from './vm';
import { permissionAction } from './node-permissions';
import { maxPhotos } from './attachment-limits.js';
import { macReader } from './node-video';
import { prepareFolder } from './new-folder';
import { Database } from 'bun:sqlite';
import { lstatSync, linkSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { secretaryFolder } from './config';
import { selectHarnesses } from './harnesses';
import { adapters } from './adapters';
import { nodeTurns } from './node-turns';

const config = `${secretaryFolder}/node.json`;
const timeout = 13_000;

function origin(input: string) {
  const url = URL.parse(input);
  if (!url) throw new Error('Некорректный адрес Host');
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !(url.protocol === 'https:' || (local && url.protocol === 'http:')))
    throw new Error('Укажите https://host без пути. HTTP разрешён только на loopback.');
  return url.origin;
}

async function readCode() {
  const input = process.stdin;
  if (!input.isTTY) return (await Bun.stdin.text()).trim();
  const wasRaw = input.isRaw;
  input.setRawMode(true);
  try {
    process.stderr.write('Код сопряжения: ');
    let code = '';
    for await (const chunk of input) {
      for (const char of chunk.toString()) {
        if (char === '\r' || char === '\n') return code.trim();
        if (char === '\x03' || char === '\x04') return '';
        if (char === '\b' || char === '\x7f') code = code.slice(0, -1);
        else code += char;
      }
    }
    return '';
  } finally {
    input.setRawMode(wasRaw);
    input.pause();
    console.error();
  }
}

function credentials(data: any) {
  if (typeof data?.id !== 'string' || !data.id || typeof data.token !== 'string' || !/^[!-~]+$/.test(data.token))
    throw new Error('Некорректные данные сопряжения');
  return { id: data.id as string, token: data.token as string };
}

const repair = 'Получите новый код и выполните bun server/node-agent.ts pair <url> --replace';

async function pair(host: string, replace: boolean) {
  const existing = lstatSync(config, { throwIfNoEntry: false });
  if (existing && !replace) throw new Error(`Уже существует ${config}. ${repair}`);
  if (existing && !existing.isFile()) throw new Error('Для замены нужен обычный файл node.json');
  const code = await readCode();
  if (!code) throw new Error('Нужен код сопряжения');
  const response = await fetch(`${host}/node/pair`, {
    method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }), signal: AbortSignal.timeout(timeout),
  });
  if (response.status === 403) throw new Error('Ошибка сопряжения (HTTP 403). Проверьте адрес Host и получите новый код сопряжения.');
  if (!response.ok) throw new Error(`Ошибка сопряжения (HTTP ${response.status})`);
  const data = credentials(await response.json().catch(() => null));
  const tmp = `${config}.${crypto.randomUUID()}`;
  try {
    writeFileSync(tmp, JSON.stringify({ host, ...data }), { flag: 'wx', mode: 0o600 });
    if (existing) renameSync(tmp, config);
    else linkSync(tmp, config);
  } finally {
    if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp);
  }
  console.log(`Сопряжение завершено. Настройки сохранены в ${config}`);
}

// A TCC prompt may outlive its WebSocket. Keep its slot until the native step returns.
export class MacWizard {
  private active?: {id:string; owner:object; cancelled:Int32Array};

  cancel(owner:object, id?:string) {
    const current=this.active;
    if (current?.owner===owner && (id===undefined || id===current.id))
      Atomics.store(current.cancelled,0,1);
  }

  start(owner:object,id:string,action:string,finish:(access:unknown)=>void) {
    if (this.active) return finish(null);
    const cancelled=new Int32Array(new SharedArrayBuffer(4));
    const current={id,owner,cancelled};
    let worker:Worker | undefined;
    const done=(access:unknown)=>{
      if (this.active!==current) return;
      this.active=undefined;
      worker?.terminate();
      if (!Atomics.load(cancelled,0)) finish(access);
    };
    this.active=current;
    try {
      worker=new Worker(new URL('./node-permissions-worker.ts',import.meta.url).href);
      worker.unref();
      worker.onmessage=event=>done(event.data);
      worker.onerror=()=>done(null);
      worker.postMessage({action,cancelled});
    } catch { done(null); }
  }
}

export async function connect(executors: Partial<typeof adapters>, url: string, token: string, instance: string, claim: (id: string) => boolean, signal: AbortSignal, vm?: BackgroundVM, status?: (state: string) => void, wizard = new MacWizard()) {
  const harnesses = Object.keys(executors);
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
  const disconnected = Promise.withResolvers<void>();
  let ready = false, closed = false, deadline = Date.now() + timeout;
  let timer = setTimeout(close, timeout);
  const video = macReader(send);
  function close() {
    if (closed) return;
    closed = true;
    if (ready) status?.('offline');
    video?.cancel();
    clearTimeout(timer);
    wizard.cancel(ws);
    disconnected.resolve();
    ws.terminate();
  }
  function send(frame: object) {
    if (closed) return;
    if (Date.now() >= deadline || ws.readyState !== WebSocket.OPEN) return close();
    try { ws.send(JSON.stringify(frame)); } catch { close(); }
  }
  let enabled = false;
  let configuring:Promise<void> | undefined;
  const turns = nodeTurns(executors, claim, send, ()=>enabled ? vm : undefined);
  const supported = !!vm && harnesses.includes('codex');
  signal.addEventListener('abort', close);
  ws.onopen = () => send({ type: 'hello', ...(supported?{backgroundVM:true}:{}), readVideo:!!video, macPermissions:process.platform==='darwin', prepareFolder:true, codexImages:true, maxImages:maxPhotos, platform: process.platform, home: homedir(), harnesses, instance });
  ws.onerror = ws.onclose = close;
  ws.onmessage = ({ data }) => {
    if (closed || Date.now() >= deadline) return close();
    try {
      const frame = JSON.parse(data);
      if (!ready && frame.type !== 'ready') return close();
      if (frame.type === 'ready' || frame.type === 'ping') {
        if (ready && frame.type === 'ready') return close();
        if (!ready && vm && supported) {
          enabled = frame.backgroundVM===true;
          vm.publish = send;
          if (enabled) send(vm.snapshot());
        }
        if (!ready) status?.('online');
        ready = true;
        deadline = Date.now() + timeout;
        clearTimeout(timer);
        timer = setTimeout(close, timeout);
        if (frame.type === 'ping') send({ type: 'pong' });
      } else if (frame.type==='configureVM' && vm && supported) {
        enabled=frame.enabled===true;
        configuring = (enabled ? vm.use(async()=>{}) : vm.stop().then(()=>send({type:'vmStatus',state:'disabled'})))
          .catch(()=>{}); // BackgroundVM publishes failures through vmStatus.
      } else if (frame.type === 'cancelMacPermissions') {
        if (typeof frame.requestId==='string') wizard.cancel(ws,frame.requestId);
      } else if (frame.type === 'macPermissions' && process.platform==='darwin' && permissionAction(frame.action)) {
        const finish = (access:unknown) => send({type:'macAccess',requestId:frame.requestId,access});
        wizard.start(ws,frame.requestId,frame.action,finish);
      } else if (frame.type === 'prepareFolder') {
        let ok=false;
        try { prepareFolder(frame.folder,frame.maxNew); ok=true; } catch {}
        send({type:'folderReady',requestId:frame.requestId,ok});
      } else if (frame.type === 'readVideo') void video?.read(frame.requestId);
      else if (frame.type === 'cancelVideoRead' && typeof frame.requestId==='string') video?.cancel(frame.requestId);
      else turns.receive(frame);
    } catch { close(); }
  };
  await disconnected.promise;
  signal.removeEventListener('abort', close);
  if (vm) vm.publish=undefined;
  await Promise.all([turns.shutdown(), configuring]);
  return ready;
}

// Bun reports the same WebSocket error for every non-101 response.
// /node checks the bearer token before attempting the upgrade.
async function denied(host: string, token: string, signal: AbortSignal) {
  const response = await fetch(host + '/node', {
    method: 'HEAD', headers: { Authorization: `Bearer ${token}` }, redirect: 'manual',
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
  }).catch(() => null);
  return response?.status === 401 || response?.status === 403;
}

async function run(db: Database, desktop: boolean) {
  const data = await Bun.file(config).json().catch(() => null);
  const { id, token } = credentials(data);
  const host = origin(data.host);
  const url = host.replace(/^http/, 'ws') + '/node';
  const instance = crypto.randomUUID();
  const controller = new AbortController();
  if (process.platform==='win32' && selectHarnesses().includes('codex'))
    await (await import('./node-windows')).discoverDesktopCodex();
  const vm = supportedVM(process.platform,process.arch) ? new BackgroundVM(process.platform==='win32'
    ? (await import('./vm-windows')).windowsProvider : (await import('./vm-provider')).limaProvider) : undefined;
  // A killed agent can leave its private hypervisor running without an idle timer.
  if (vm) await vm.stop().catch(()=>{});
  const stop = () => controller.abort();
  if (desktop) {
    // The parent closes stdin on quit or crash, including on Windows.
    process.stdin.once('end', stop);
    process.stdin.resume();
  }
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  try {
    const insert = db.query('INSERT OR IGNORE INTO started VALUES (?, ?)');
    const claim = (turnId: string) => insert.run(id, turnId).changes === 1;
    const { signal } = controller;
    const wizard=new MacWizard();
    let backoff = 1000;
    while (!signal.aborted) {
      const executors = Object.fromEntries(selectHarnesses().filter(name => Bun.which(name, {PATH:process.env.PATH})).map(name => [name, adapters[name]]));
      if (await connect(executors, url, token, instance, claim, signal, vm, desktop ? console.log : undefined, wizard)) backoff = 1000;
      else if (!signal.aborted && await denied(host, token, signal))
        throw new Error(`Host отказал в доступе. ${repair}`);
      if (signal.aborted) break;
      console.error('Нет связи с Host. Пробую подключиться снова.');
      try { await delay(backoff * (0.5 + Math.random() / 2), undefined, { signal }); }
      catch (error) { if (!signal.aborted) throw error; }
      backoff = Math.min(30000, backoff * 2);
    }
  } finally {
    if (vm && vm.snapshot().state!=='stopped') await vm.stop().catch(()=>{});
    if (desktop) process.stdin.pause();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

async function main() {
  const [command, ...args] = Bun.argv.slice(2);
  const pairing = command === 'pair' && (args.length === 1 || (args.length === 2 && args[1] === '--replace'));
  if (!pairing && !(['run','desktop'].includes(command) && !args.length))
    throw new Error('bun server/node-agent.ts pair <url> [--replace] | run');
  const host = pairing ? origin(args[0]) : null;
  mkdirSync(secretaryFolder, { recursive: true, mode: 0o700 });
  // SQLite keeps the exclusive lock across commits and releases it even on process death.
  const db = new Database(`${secretaryFolder}/node.sqlite`);
  try {
    db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS started (node TEXT, turn TEXT, PRIMARY KEY(node,turn)); COMMIT');
    if (host) await pair(host, args.length === 2);
    else await run(db, command === 'desktop');
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error: any) {
    console.error(error.code === 'SQLITE_BUSY' ? 'Node уже запущена' : error.message);
    process.exitCode = 1;
  }
}
