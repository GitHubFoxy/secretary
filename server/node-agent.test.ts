import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nodeProxy } from './node-proxy';

async function until(check: () => boolean, timeout = 4000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error('timeout');
    await Bun.sleep(10);
  }
}

test('Node: сопряжение, один процесс, порядок событий, обрыв и повторный start', async () => {
  const home = mkdtempSync(join(tmpdir(), 'node-test-'));
  const config = join(home, '.secretary/node.json');
  const log = join(home, 'calls.log');
  writeFileSync(join(home, 'codex'), `#!/bin/sh
echo $$ > pid
exec "${process.execPath}" "${import.meta.dir}/test-fixtures/fake-codex.ts" "$@"
`, { mode: 0o755 });
  const cli = (...args: string[]) => Bun.spawn([process.execPath, join(import.meta.dir, 'node-agent.ts'), ...args], {
    env: { HOME: home, PATH: home }, stdin: new Blob(['code\n']), stdout: 'pipe', stderr: 'pipe',
  });
  const frames: any[] = [];
  let send: (frame: object) => void, disconnect: () => void;
  let pairs = 0;
  const host = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req, server) {
      const path = new URL(req.url).pathname;
      if (path === '/node/pair' && req.method === 'POST' && (await req.json()).code === 'code') {
        pairs++;
        return Response.json({ id: 'one', token: 'secret' });
      }
      if (path === '/node' && req.headers.get('authorization') === 'Bearer secret' && server.upgrade(req)) return;
      return new Response(null, { status: 403 });
    },
    websocket: {
      open(ws) {
        send = frame => ws.send(JSON.stringify(frame));
        disconnect = () => ws.terminate();
      },
      message(_, data) { frames.push(JSON.parse(String(data))); },
    },
  });
  let agent: ReturnType<typeof cli> | undefined;
  try {
    expect(await cli('pair', 'http://example.org').exited).toBe(1);
    expect(await cli('pair', String(host.url)).exited).toBe(0);
    expect(statSync(config).mode & 0o777).toBe(0o600);
    expect(await cli('pair', String(host.url)).exited).toBe(1);
    expect(pairs).toBe(1);
    agent = cli('run');
    await until(() => frames.length > 0);
    expect(frames[0]).toMatchObject({ type: 'hello', home, platform: process.platform, harnesses: ['codex'] });
    const copy = cli('run');
    try {
      await until(() => copy.exitCode !== null);
      expect(copy.exitCode).toBe(1);
    } finally { copy.kill(); }
    send!({ type: 'ready' });
    send!({ type: 'ping' });
    const start = { type: 'start', turnId: 'a', sessionId: 1, harness: 'codex', text: 'LONG', mcp: false,
      options: { folder: home, model: 'm', reasoning: null, resumeId: null } };
    send!({ ...start, turnId: 'invalid', options: { ...start.options, folder: 'C:\\work' } });
    await until(() => frames.some(f => f.turnId === 'invalid'));
    expect(frames.find(f => f.turnId === 'invalid')).toMatchObject({ type: 'finish', ok: false, error: 'Неверный путь на Node' });
    send!(start);
    send!(start);
    await until(() => frames.some(f => f.type === 'accepted'));
    expect(frames[1]).toEqual({ type: 'pong' });
    const pid = Number(readFileSync(join(home, 'pid')));
    disconnect!();
    await until(() => frames.at(-1).type === 'hello');
    expect(() => process.kill(pid, 0)).toThrow();
    expect(frames.at(-1)).toEqual(frames[0]);
    send!({ type: 'ready' });
    send!(start);
    send!({ ...start, turnId: 'b', text: 'hello', mcp: true });
    await until(() => frames.some(f => f.type === 'finish' && f.turnId === 'b'));
    const events = frames.filter(f => f.turnId === 'b');
    expect(events.map(f => f.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events.map(f => f.type)).toContain('accepted');
    expect(events.map(f => f.type)).toContain('event');
    expect(events.at(-1).ok).toBe(true);
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(2);
    for (const type of ['interrupt', 'stop']) {
      send!({ ...start, turnId: type });
      await until(() => frames.some(f => f.turnId === type && f.type === 'accepted'));
      send!({ type, turnId: type });
      await until(() => frames.some(f => f.turnId === type && f.type === 'finish' && !f.ok));
    }
    agent.kill('SIGTERM');
    await until(() => agent!.exitCode !== null);
    expect(await agent.exited).toBe(0);
    agent = cli('run');
    await until(() => frames.at(-1).type === 'hello');
    expect(frames.at(-1).instance).not.toBe(frames[0].instance);
    send!({ type: 'ready' });
    send!(start);
    send!({ ...start, turnId: 'after-restart', text: 'next' });
    await until(() => frames.some(f => f.turnId === 'after-restart' && f.type === 'finish' && f.ok));
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(5);
  } finally {
    agent?.kill('SIGKILL');
    host.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);

test('MCP принимает только локальный запрос с токеном хода и ответ с тем же requestId', async () => {
  const frames: any[] = [];
  const proxy = nodeProxy('turn', frame => frames.push(frame));
  const request = (headers = {}) => fetch(proxy.mcpUrl, {
    method: 'POST', headers: { Authorization: `Bearer ${proxy.mcpToken}`, ...headers }, body: '{"id":1}',
  });
  try {
    expect((await request({ Authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await request({ Origin: 'https://example.org' })).status).toBe(403);
    expect((await request({ Host: 'example.org' })).status).toBe(403);
    expect(frames).toHaveLength(0);
    const response = request();
    await until(() => frames.length === 1);
    expect(frames[0]).toMatchObject({ type: 'mcp', turnId: 'turn', body: { id: 1 } });
    const result = { type: 'mcpResult' as const, turnId: 'turn', requestId: frames[0].requestId, status: 200, body: '{"ok":true}' };
    proxy.result({ ...result, turnId: 'other', body: 'wrong' });
    proxy.result(result);
    expect(await (await response).json()).toEqual({ ok: true });
  } finally { await proxy.close(); }
});

test('Node завершает группу процессов без ping даже при открытом WebSocket', async () => {
  const home = mkdtempSync(join(tmpdir(), 'node-heartbeat-'));
  const child = join(home, 'child');
  writeFileSync(join(home, 'codex'), '#!/bin/sh\n/bin/sleep 30 &\necho $! > child\nwait\n', { mode: 0o755 });
  let connections = 0;
  const host = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req, server) {
      if (!server.upgrade(req)) return new Response(null, { status: 400 });
    },
    websocket: {
      idleTimeout: 0,
      message(ws, data) {
        if (JSON.parse(String(data)).type !== 'hello') return;
        ws.send('{"type":"ready"}');
        if (++connections === 1) ws.send(JSON.stringify({
          type: 'start', turnId: 'stalled', sessionId: 2, harness: 'codex', text: 'test',
          options: { folder: home, model: 'm', reasoning: null, resumeId: null }, mcp: false,
        }));
      },
    },
  });
  await Bun.write(join(home, '.secretary/node.json'), JSON.stringify({ host: String(host.url), token: 'test', id: 'one' }));
  const agent = Bun.spawn([process.execPath, join(import.meta.dir, 'node-agent.ts'), 'run'], {
    env: { HOME: home, PATH: home }, stderr: 'pipe',
  });
  try {
    await until(() => Bun.file(child).size > 0);
    const pid = Number(readFileSync(child));
    const started = Date.now();
    await until(() => connections > 1, 16000);
    expect(Date.now() - started).toBeGreaterThan(12000);
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    agent.kill('SIGTERM');
    await agent.exited;
    host.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 22000);

test('Node заменяет конфиг только явно, после успешного сопряжения и без работающего агента', async () => {
  const home = mkdtempSync(join(tmpdir(), 'node-repair-'));
  const config = join(home, '.secretary/node.json');
  const release = Promise.withResolvers<void>();
  let pairs = 0, attempts = 0, status = 503;
  const host = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      if (req.method === 'POST') {
        pairs++;
        if (pairs === 1) return new Response('private-reason', { status: 403 });
        if (pairs === 2) return Response.json({ token: 'private-new' });
        await release.promise;
        return Response.json({ id: 'new', token: 'private-new' });
      }
      if (req.headers.get('authorization') !== 'Bearer private-old') return new Response(null, { status: 400 });
      if (req.headers.has('upgrade')) attempts++;
      return new Response(null, { status });
    },
  });
  const old = JSON.stringify({ host: host.url.origin, id: 'old', token: 'private-old' });
  await Bun.write(config, old);
  const cli = (...args: string[]) => Bun.spawn([process.execPath, join(import.meta.dir, 'node-agent.ts'), ...args], {
    env: { HOME: home, PATH: home }, stdin: new Blob(['private-code\n']), stdout: 'pipe', stderr: 'pipe',
  });
  const pair = async (exit: number, ...flags: string[]) => {
    const proc = cli('pair', host.url.origin, ...flags);
    expect(await proc.exited).toBe(exit);
    const output = await proc.stdout.text() + await proc.stderr.text();
    expect(output).not.toContain('private-');
    if (exit) expect(readFileSync(config, 'utf8')).toBe(old);
    return output;
  };
  const agent = cli('run');
  try {
    await until(() => attempts >= 2);
    await pair(1, '--replace');
    expect(pairs).toBe(0);
    status = 401;
    await until(() => agent.exitCode !== null);
    expect(agent.exitCode).toBe(1);
    const output = await agent.stderr.text() + await agent.stdout.text();
    expect(output).toContain('pair <url> --replace');
    expect(output).not.toContain('private-');
    await pair(1);
    const saved = join(home, 'saved');
    renameSync(config, saved);
    symlinkSync(saved, config);
    await pair(1, '--replace');
    renameSync(saved, config);
    expect(pairs).toBe(0);
    const denied = await pair(1, '--replace');
    expect(denied).toContain('HTTP 403');
    expect(denied).toContain('Проверьте адрес Host и получите новый код сопряжения');
    await pair(1, '--replace');
    const replacing = pair(0, '--replace');
    await until(() => pairs === 3);
    const copy = cli('run');
    try {
      await until(() => copy.exitCode !== null);
      expect(await copy.stderr.text()).toContain('уже запущена');
      expect(readFileSync(config, 'utf8')).toBe(old);
    } finally {
      copy.kill();
      release.resolve();
      await replacing;
    }
    expect(await Bun.file(config).json()).toEqual({ host: host.url.origin, id: 'new', token: 'private-new' });
    expect(statSync(config).mode & 0o777).toBe(0o600);
  } finally {
    release.resolve();
    agent.kill();
    await agent.exited;
    host.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 10000);

test('Трей получает статус подключения, закрытие канала останавливает Node', async () => {
  const home = mkdtempSync(join(tmpdir(), 'node-desktop-'));
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req, server) {
      if (server.upgrade(req)) return;
      return Response.json({ id:'desktop', token:'test' });
    },
    websocket: { message(socket) { socket.send(JSON.stringify({type:'ready'})); } },
  });
  const cli = (...args:string[]) => Bun.spawn([process.execPath, join(import.meta.dir,'node-agent.ts'), ...args], {
    env:{HOME:home,USERPROFILE:home,PATH:home,SECRETARY_HARNESSES:'claude'},
    stdin:'pipe',stdout:'pipe',stderr:'pipe',
  });
  let agent;
  try {
    const pair = cli('pair',server.url.origin);
    pair.stdin.write('test'); pair.stdin.end();
    expect(await pair.exited).toBe(0);
    agent = cli('desktop');
    const reader = agent.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value).trim()).toBe('online');
    agent.stdin.end();
    await until(()=>agent.exitCode !== null);
    expect(agent.exitCode).toBe(0);
  } finally {
    agent?.kill();
    server.stop(true);
    rmSync(home,{recursive:true,force:true});
  }
});

test('Mac wizard keeps a cancelled native operation exclusive across reconnects',async()=>{
  const {MacWizard}=await import('./node-agent');
  const original=globalThis.Worker;
  const workers:FakeWorker[]=[];
  class FakeWorker {
    onmessage!:(event:{data:unknown})=>void;
    cancelled!:Int32Array;
    terminated=false;
    constructor(){workers.push(this)}
    postMessage(data:{cancelled:Int32Array}){this.cancelled=data.cancelled}
    unref(){}
    terminate(){this.terminated=true}
  }
  try {
    globalThis.Worker=FakeWorker as unknown as typeof Worker;
    const wizard=new MacWizard(), a={}, b={};
    const replies:unknown[]=[];
    const done=(value:unknown)=>replies.push(value);
    wizard.start(a,'first','next',done);
    wizard.cancel(b,'first');
    wizard.cancel(a,'wrong');
    expect(workers[0].cancelled[0]).toBe(0);
    wizard.cancel(a);
    expect(workers[0].cancelled[0]).toBe(1);
    wizard.start(b,'second','next',done);
    expect(workers).toHaveLength(1);
    expect(replies).toEqual([null]);
    workers[0].onmessage({data:'late'});
    expect(workers[0].terminated).toBe(true);
    wizard.start(b,'third','check',done);
    workers[1].onmessage({data:'fresh'});
    expect(replies).toEqual([null,'fresh']);
  } finally {globalThis.Worker=original}
});
