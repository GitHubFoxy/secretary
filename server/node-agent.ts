import { Database } from 'bun:sqlite';
import { lstatSync, linkSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { secretaryFolder } from './config';
import { selectHarnesses } from './harnesses';
import { nodeTurns } from './node-turns';

const config = `${secretaryFolder}/node.json`;
const timeout = 13_000;

function origin(input: string) {
  const url = new URL(input);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !(url.protocol === 'https:' || (local && url.protocol === 'http:')))
    throw new Error('Укажите https://host без пути. HTTP разрешён только на loopback.');
  return url.origin;
}

async function readCode() {
  if (!process.stdin.isTTY) return (await Bun.stdin.text()).trim();
  const result = Bun.spawnSync(['/bin/bash', '-c', 'read -rs -p "Код сопряжения: " code && printf "%s" "$code"'],
    { stdin: 'inherit', stdout: 'pipe', stderr: 'inherit' });
  console.error();
  return result.success ? result.stdout.toString().trim() : '';
}

function credentials(data: any) {
  if (typeof data?.id !== 'string' || !data.id || typeof data.token !== 'string' || !/^[!-~]+$/.test(data.token))
    throw new Error('Некорректные данные сопряжения');
  return { id: data.id as string, token: data.token as string };
}

async function pair(host: string) {
  if (lstatSync(config, { throwIfNoEntry: false })) throw new Error(`Уже существует ${config}`);
  const code = await readCode();
  if (!code) throw new Error('Нужен код сопряжения');
  const response = await fetch(`${host}/node/pair`, {
    method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }), signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error(`Ошибка сопряжения (HTTP ${response.status})`);
  const data = credentials(await response.json().catch(() => null));
  mkdirSync(secretaryFolder, { recursive: true, mode: 0o700 });
  const tmp = `${config}.${crypto.randomUUID()}`;
  try {
    writeFileSync(tmp, JSON.stringify({ host, ...data }), { flag: 'wx', mode: 0o600 });
    linkSync(tmp, config);
  } finally {
    if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp);
  }
  console.log(`Сопряжение завершено. Настройки сохранены в ${config}`);
}

async function connect(url: string, token: string, instance: string, claim: (id: string) => boolean, signal: AbortSignal) {
  const harnesses = selectHarnesses().filter(name => Bun.which(name));
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
  const disconnected = Promise.withResolvers<void>();
  let ready = false, closed = false, deadline = Date.now() + timeout;
  let timer = setTimeout(close, timeout);
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    disconnected.resolve();
    ws.terminate();
  }
  function send(frame: object) {
    if (closed) return;
    if (Date.now() >= deadline || ws.readyState !== WebSocket.OPEN) return close();
    try { ws.send(JSON.stringify(frame)); } catch { close(); }
  }
  const turns = nodeTurns(harnesses, claim, send);
  signal.addEventListener('abort', close);
  ws.onopen = () => send({ type: 'hello', platform: process.platform, home: homedir(), harnesses, instance });
  ws.onerror = ws.onclose = close;
  ws.onmessage = ({ data }) => {
    if (closed || Date.now() >= deadline) return close();
    try {
      const frame = JSON.parse(data);
      if (!ready && frame.type !== 'ready') return close();
      if (frame.type === 'ready' || frame.type === 'ping') {
        if (ready && frame.type === 'ready') return close();
        ready = true;
        deadline = Date.now() + timeout;
        clearTimeout(timer);
        timer = setTimeout(close, timeout);
        if (frame.type === 'ping') send({ type: 'pong' });
      } else turns.receive(frame);
    } catch { close(); }
  };
  await disconnected.promise;
  signal.removeEventListener('abort', close);
  await turns.shutdown();
  return ready;
}

async function run() {
  const data = await Bun.file(config).json().catch(() => null);
  const { id, token } = credentials(data);
  const url = origin(data.host).replace(/^http/, 'ws') + '/node';
  const instance = crypto.randomUUID();
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  // SQLite keeps the exclusive lock across commits and releases it even on process death.
  const db = new Database(`${secretaryFolder}/node.sqlite`);
  try {
    db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS started (node TEXT, turn TEXT, PRIMARY KEY(node,turn)); COMMIT');
    const insert = db.query('INSERT OR IGNORE INTO started VALUES (?, ?)');
    const claim = (turnId: string) => insert.run(id, turnId).changes === 1;
    const { signal } = controller;
    let backoff = 1000;
    while (!signal.aborted) {
      if (await connect(url, token, instance, claim, signal)) backoff = 1000;
      if (signal.aborted) break;
      console.error('Нет связи с Host. Пробую подключиться снова.');
      try { await delay(backoff * (0.5 + Math.random() / 2), undefined, { signal }); }
      catch (error) { if (!signal.aborted) throw error; }
      backoff = Math.min(30000, backoff * 2);
    }
  } finally {
    db.close();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

if (import.meta.main) {
  const [command, ...args] = Bun.argv.slice(2);
  try {
    if (command === 'pair' && args.length === 1) await pair(origin(args[0]));
    else if (command === 'run' && !args.length) await run();
    else throw new Error('bun server/node-agent.ts pair https://host | run');
  } catch (error: any) {
    console.error(error.code === 'SQLITE_BUSY' ? 'Node уже запущена' : error.message);
    process.exitCode = 1;
  }
}
