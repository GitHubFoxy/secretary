import { Database } from 'bun:sqlite';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { Nodes } from '../server/nodes';
import { spawnHarness } from '../server/harness';
import { validFolder } from '../web/src/thread-form.js';

const mode = Bun.argv[2];
if (mode === '--probe') {
  // Synthetic frames only. Keep platform fixed to isolate path handling.
  for (const [label, home] of [
    ['control', '/demo'], ['drive', 'C:\\Users\\Demo'], ['UNC', '\\\\demo\\share'],
  ]) {
    const db = new Database(':memory:');
    const nodes = new Nodes(db, () => {});
    const { code } = nodes.issue('demo');
    const body = JSON.stringify({ code });
    const response = await nodes.pair(new Request('http://127.0.0.1/node/pair', {
      method: 'POST', body, headers: { 'content-length': String(body.length) },
    }));
    if (!response.ok) throw Error('pair');
    const { id } = await response.json();
    let closed = false, ready = false;
    const socket = {
      send(s: string) { ready = JSON.parse(s).type === 'ready'; return s.length; },
      close() { closed = true; },
    };
    nodes.connect(id, socket);
    nodes.receive(id, socket, JSON.stringify({
      type: 'hello', platform: 'win32', home, instance: crypto.randomUUID(), harnesses: [],
    }));
    const folder = validFolder({folder:home, nodeId:id}, [{id,platform:'win32'}]);
    console.log({ label, ready, closed, folder });
    const allowed = label === 'drive';
    if (ready !== allowed || closed === allowed || folder !== allowed) process.exitCode = 1;
    nodes.disconnect(id, socket);
    db.close();
  }
} else {
  const home = resolve('test home');
  if (mode !== '--windows' || process.platform !== 'win32' ||
      homedir() !== home || process.env.HOME !== home || process.env.USERPROFILE !== home ||
      !existsSync(home) || readdirSync(home).length !== 0) throw Error('Нужен чистый стенд Windows');

  try {
    await checkStop(home);
  } catch (error) {
    console.error('Ошибка проверки остановки CLI',error);
    process.exitCode = 1;
  }

  const db = new Database(':memory:');
  const nodes = new Nodes(db, () => {});
  let hello = false;
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req, server) {
      const path = new URL(req.url).pathname;
      if (path === '/node/pair') return nodes.pair(req);
      const id = nodes.authorize(req);
      if (path === '/node' && id && server.upgrade(req, { data: id })) return;
      return new Response(null, { status: 403 });
    },
    websocket: {
      data: '' as string,
      open(ws) { nodes.connect(ws.data, ws); },
      message(ws, frame) {
        nodes.receive(ws.data, ws, frame);
        hello = true;
      },
      close(ws) { nodes.disconnect(ws.data, ws); },
    },
  });
  const cli = (args: string[], input = '') => Bun.spawn([
    process.execPath, resolve('server/node-agent.ts'), ...args,
  ], { stdin: input ? new Blob([input]) : 'ignore', stdout: 'ignore', stderr: 'ignore', timeout: 10000 });
  try {
    const { code } = nodes.issue('demo');
    const pair = await cli(['pair', String(server.url)], code + '\n').exited;
    console.log({ pair });
    if (pair !== 0) throw Error('pair');
    const agent = cli(['run']);
    try {
      for (let i = 0; i < 50 && !hello && agent.exitCode === null; i++) await Bun.sleep(100);
      const machine = nodes.list()[0];
      const ready = machine?.online && machine.platform === 'win32' && machine.home === home;
      console.log({ hello, ready, platform: machine?.platform });
      if (!ready) process.exitCode = 1;
    } finally {
      if (agent.exitCode === null) agent.kill();
      await agent.exited;
    }
  } finally {
    server.stop(true);
    db.close();
  }
}

async function checkStop(home: string) {
  // Independent of the Host handshake. The grandchild expires even if stop misses it.
  const stop = new AbortController();
  await Bun.write(join(home, 'tool.js'), `
    setInterval(() => require('fs').appendFileSync('beat', '.'), 100);
    setTimeout(() => process.exit(), 10000);
  `);
  await Bun.write(join(home, 'parent.js'), `
    if (process.cwd() !== process.env.HOME) throw Error('Wrong cwd');
    Bun.spawn([process.execPath, 'tool.js'], {stdio:['ignore','inherit','inherit']});
    setTimeout(() => process.exit(), 12000);
  `);
  const run = spawnHarness([process.execPath, 'parent.js'], home, {
    stop: stop.signal, interrupt: new AbortController().signal,
  });
  const beat = join(home, 'beat');
  try {
    for (let i = 0; i < 50 && !existsSync(beat); i++) await Bun.sleep(100);
    if (!existsSync(beat) || run.child.exitCode !== null) throw Error('CLI не готов');
    stop.abort();
    await Promise.race([run.child.exited, Bun.sleep(1500)]);
    const exited = run.child.exitCode !== null || run.child.signalCode !== null;
    const before = readFileSync(beat,'utf8');
    await Bun.sleep(1000);
    const continued = before !== readFileSync(beat,'utf8');
    console.log({ exited, continued });
    if (!exited || continued) process.exitCode = 1;
  } finally { await run.close(); }
}
