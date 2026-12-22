// Run from an unpacked git archive with Bun. Never inherit harnesses or credentials.
import assert from 'node:assert/strict';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  existsSync,
  writeFileSync,
  realpathSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'machines-'));
const children = new Set<Bun.Subprocess>();
const windows = process.platform === 'win32';
const bun = process.execPath;
const ports = Array.from({ length: 3 }, () =>
  Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() }),
);
const [http, mcp, preview] = ports.map((p) => String(p.port));
for (const p of ports) await p.stop(true);
const origin = 'http://127.0.0.1:' + http;

function install(name: string) {
  const home = join(root, name);
  const folder = join(home, 'test project');
  const bin = join(home, 'bin');
  mkdirSync(folder, { recursive: true });
  mkdirSync(bin);
  cpSync('server', join(home, 'server'), { recursive: true });
  const env = {
    HOME: home,
    USERPROFILE: home,
    PATH: bin,
    TMPDIR: home,
    TEMP: home,
    TMP: home,
    ...(windows && { SystemRoot: process.env.SystemRoot, PATHEXT: '.EXE' }),
    SECRETARY_PORT: http,
    SECRETARY_MCP_PORT: mcp,
    SECRETARY_PREVIEW_PORT: preview,
    SECRETARY_HARNESSES: 'claude,codex',
  };
  function start(args: string[], input = '') {
    const child = Bun.spawn([bun, ...args], {
      cwd: home,
      env,
      stdin: new Blob([input]),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    children.add(child);
    child.exited.then(() => children.delete(child));
    return child;
  }
  const check = Bun.spawnSync([bun, '-e', 'process.exit(require("os").homedir() === process.env.HOME ? 0 : 1)'], {
    cwd: home,
    env,
  });
  assert(check.success, 'HOME isolation');
  const cli = join(bin, windows ? 'claude.exe' : 'claude');
  const fixture = join(home, 'machines-cli.ts');
  cpSync('tests/machines/machines-cli.ts', fixture);
  if (windows) {
    assert(Bun.spawnSync([bun, 'build', '--compile', fixture, '--outfile', cli], { cwd: home, env }).success);
  } else {
    symlinkSync(bun, join(bin, 'bun'));
    writeFileSync(cli, '#!/usr/bin/env bun\n' + readFileSync(fixture, 'utf8'), { mode: 0o700 });
  }
  function calls() {
    const path = join(home, 'calls.log');
    return existsSync(path)
      ? readFileSync(path, 'utf8')
          .trim()
          .split('\n')
          .map((line) => {
            const { cwd, text } = JSON.parse(line);
            assert.equal(realpathSync(cwd), realpathSync(folder));
            return text;
          })
      : [];
  }
  return { home, folder, start, calls, run: () => start(['server/node-agent.ts', 'run']) };
}

async function until(label: string, predicate: () => unknown) {
  const end = Date.now() + 15000;
  while (!(await predicate())) {
    if (Date.now() > end) throw Error('Timeout ' + label);
    await Bun.sleep(25);
  }
}
async function exitCode(child: Bun.Subprocess) {
  await until('process exit', () => child.exitCode !== null || child.signalCode !== null);
  return child.exited;
}
async function stop(child: Bun.Subprocess) {
  child.kill();
  const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
  try {
    await child.exited;
  } finally {
    clearTimeout(timer);
  }
}
let socket: WebSocket;
let nodes: any[] = [],
  sessions: any[] = [],
  messages: any[] = [];
const replies = new Map<string, any>();
const queues = new Map<number, any[]>();
async function command(type: string, fields = {}, reject = false) {
  const requestId = crypto.randomUUID();
  socket.send(JSON.stringify({ type, requestId, ...fields }));
  await until(type, () => replies.has(requestId));
  const result = replies.get(requestId);
  assert.equal(result.type, reject ? 'error' : 'reply', type + ' ' + (result.message ?? ''));
  return result;
}
const send = (id: number, text: string, clientMessageId = crypto.randomUUID(), reject = false) =>
  command('send', { id, text, clientMessageId }, reject);
const answered = (id: number, text: string) =>
  until('answer ' + text, () => messages.some((m) => m.sessionId === id && m.message.text === 'ANSWER ' + text));

try {
  const host = install('host'),
    a = install('alpha'),
    b = install('beta');
  let cookie = '';
  async function boot() {
    const child = host.start(['server/index.ts']);
    await until('Host', async () => {
      if (child.exitCode !== null) throw Error('Host exited ' + child.exitCode);
      return fetch(origin + '/health').then(
        (r) => r.ok,
        () => false,
      );
    });
    if (!cookie) {
      const code = await new Response(
        host.start(['-e', 'console.log(require("./server/auth").createCode())']).stdout,
      ).text();
      const response = await fetch(origin + '/pair', {
        method: 'POST',
        headers: { accept: 'application/json' },
        body: new URLSearchParams({ code: code.trim() }),
      });
      assert(response.ok);
      cookie = response.headers.get('set-cookie')!.split(';')[0];
    }
    queues.clear();
    nodes = [];
    sessions = [];
    socket = new WebSocket(origin.replace('http', 'ws') + '/ws', { headers: { cookie, origin } });
    socket.onmessage = ({ data }) => {
      const frame = JSON.parse(data);
      if (frame.type === 'queue') queues.set(frame.sessionId, frame.items);
      if (frame.type === 'nodes') nodes = frame.nodes;
      if (frame.type === 'sessions') sessions = frame.sessions;
      if (frame.type === 'message') messages.push(frame);
      if (['reply', 'error'].includes(frame.type)) replies.set(frame.requestId, frame);
    };
    await until('sessions', () => sessions.length);
    return child;
  }
  let server = await boot();
  async function pair(machine: typeof a, name: string) {
    const { code } = await command('pairNode', { name });
    assert.equal(await exitCode(machine.start(['server/node-agent.ts', 'pair', origin], code)), 0);
    const replay = await fetch(origin + '/node/pair', {
      method: 'POST',
      body: JSON.stringify({ code }),
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(replay.status, 403);
    const agent = machine.run();
    await until(name, () => nodes.some((n) => n.name === name && n.online));
    const node = nodes.find((n) => n.name === name);
    assert.deepEqual(node.harnesses, ['claude']);
    assert.equal(node.home, machine.home);
    return { agent, id: node.id };
  }
  const alpha = await pair(a, 'alpha'),
    beta = await pair(b, 'beta');
  assert.equal(await exitCode(a.run()), 1);
  console.log('PASS Host + 2 Node, pairing, replay, exclusive agent');
  const settings = { harness: 'claude', model: 'test', folder: a.folder, nodeId: alpha.id };
  await command('create', { ...settings, folder: 'relative' }, true);
  await command('create', { ...settings, harness: 'codex' }, true);
  const x = (await command('create', settings)).id;
  const y = (await command('create', { ...settings, nodeId: beta.id, folder: b.folder })).id;
  const local = (await command('create', { ...settings, nodeId: null, folder: host.folder })).id;
  const key = crypto.randomUUID();
  await send(x, 'first', key);
  await send(x, 'first', key);
  await send(y, 'wrong', key, true);
  await send(y, 'second');
  await send(local, 'local');
  await Promise.all([answered(x, 'first'), answered(y, 'second'), answered(local, 'local')]);
  console.log('PASS folder, harness, routing, message receipts');
  await send(x, 'LONG');
  await until('accepted', () => messages.some((m) => m.sessionId === x && m.message.text === 'LONG'));
  await stop(alpha.agent);
  await until('offline', () => nodes.some((n) => n.id === alpha.id && !n.online));
  const cancelId = crypto.randomUUID();
  await send(x, 'cancel offline', cancelId);
  await until('offline queue broadcast', () => queues.get(x)?.[0]?.clientMessageId === cancelId);
  await command('cancelQueued', {id:x, messageId:queues.get(x)![0].id});
  await until('cancelled offline', () => queues.get(x)?.length === 0);
  console.log('PASS offline queue broadcast and cancellation without reload');
  await send(x, 'queued1');
  await send(x, 'queued2');
  await send(y, 'independent');
  await answered(y, 'independent');
  assert.deepEqual(a.calls(), ['first', 'LONG']);
  const pending = async () => (await command('read', { id: x })).queue.map((item) => item.text);
  assert.deepEqual(await pending(), ['queued1', 'queued2']);
  await send(y, 'NO_ACK');
  await until('unconfirmed stdin', () => b.calls().includes('NO_ACK'));
  socket.close();
  await stop(server);
  server = await boot();
  await until('auto reconnect', () => nodes.some((n) => n.id === beta.id && n.online));
  assert.deepEqual(await pending(), ['queued1', 'queued2']);
  const history = await command('read', { id: y });
  assert.equal(history.messages.filter((m) => m.kind === 'uncertain' && m.text === 'NO_ACK').length, 1);
  console.log('PASS uncertain delivery after restart');
  alpha.agent = a.run();
  await answered(x, 'queued1');
  await answered(x, 'queued2');
  await send(x, 'first', key);
  assert.deepEqual(await pending(), []);
  const accepted = (await command('read', { id: x })).messages.filter((m) => m.text === 'LONG');
  assert.deepEqual(
    accepted.map((m) => m.kind),
    ['user'],
  );
  console.log('PASS accepted disconnect, offline FIFO, Host restart, reconnect');
  await command('revokeNode', { nodeId: alpha.id });
  assert.equal(await exitCode(alpha.agent), 1);
  socket.close();
  await stop(server);
  await boot();
  await until('remaining machine', () => nodes.length === 1 && nodes[0].id === beta.id && nodes[0].online);
  assert.equal(await exitCode(a.run()), 1);
  await send(x, 'blocked', undefined, true);
  await send(y, 'survivor');
  await answered(y, 'survivor');
  assert.deepEqual(a.calls(), ['first', 'LONG', 'queued1', 'queued2']);
  assert.deepEqual(b.calls(), ['second', 'independent', 'NO_ACK', 'survivor']);
  assert.deepEqual(host.calls(), ['local']);
  console.log('PASS revoke, persisted denial, exact stdin counts alpha=4 beta=4 host=1');
} finally {
  socket?.close();
  await Promise.all([...children].map(stop));
  rmSync(root, { recursive: true, force: true });
}
