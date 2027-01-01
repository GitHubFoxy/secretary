import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { jsonRpc } from '../../server/json-rpc';
import { Nodes } from '../../server/nodes';
import { spawnHarness } from '../../server/harness';
import { validFolder } from '../../web/src/thread-form.js';

const mode = Bun.argv[2];
if (mode === '--probe') {
  // Synthetic frames only. Keep platform fixed to isolate path handling.
  for (const [label, home] of [
    ['control', '/demo'], ['drive', 'C:\\Users\\Demo'], ['UNC', '\\\\demo\\share'],
    ['trailing dot', 'C:/demo.'], ['trailing space', 'C:/demo '], ['directory space', 'C:/demo /work'],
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
    await inheritedPipes(home);
  } catch (error) {
    console.error('Ошибка проверки остановки CLI',error);
    process.exitCode = 1;
  }

  await roundtrip(home);
}

async function roundtrip(home: string) {
  const bin = join(home, 'bin');
  const folder = join(home, 'demo project');
  mkdirSync(bin);
  mkdirSync(folder);
  const env = {
    HOME: home, USERPROFILE: home, PATH: bin, PATHEXT: '.EXE',
    SystemRoot: process.env.SystemRoot, TEMP: home, TMP: home,
    APPDATA: home, LOCALAPPDATA: home, SECRETARY_HARNESSES: 'codex',
  };
  const build = Bun.spawn([process.execPath, 'build', '--compile',
    'server/test-fixtures/fake-codex.ts', '--outfile', join(bin, 'codex.exe')],
    { env, stdout: 'ignore', stderr: 'inherit', timeout: 60000 });
  assert.equal(await build.exited, 0, 'Сборка тестового CLI');

  const db = new Database(':memory:');
  const nodes = new Nodes(db, () => {});
  type Link = { send(data: string): number; close(code?: number): void };
  let link: Link;
  let hello = 0, denied = false;
  let start = '';
  let drop: () => void;
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req, server) {
      const path = new URL(req.url).pathname;
      if (path === '/node/pair') return nodes.pair(req);
      const id = nodes.authorize(req);
      if (path === '/node' && id && server.upgrade(req, { data: { id } })) return;
      if (path === '/node' && !id && req.method === 'HEAD') denied = true;
      return new Response(null, { status: 403 });
    },
    websocket: {
      data: {} as { id: string; link?: Link },
      open(ws) {
        const { id } = ws.data;
        link = ws.data.link = {
          send(data) {
            if (JSON.parse(data).type === 'start') start = data;
            return ws.send(data);
          },
          close(code) { ws.close(code); },
        };
        drop = () => ws.terminate();
        nodes.connect(id, link);
      },
      message(ws, frame) {
        nodes.receive(ws.data.id, ws.data.link!, frame);
        if (JSON.parse(String(frame)).type === 'hello') hello++;
      },
      close(ws) { nodes.disconnect(ws.data.id, ws.data.link!); },
    },
  });
  const cli = (args: string[], input = '') => Bun.spawn([
    process.execPath, resolve('server/node-agent.ts'), ...args,
  ], { env, cwd: home, stdin: input ? new Blob([input]) : 'ignore',
    stdout: 'ignore', stderr: 'pipe', timeout: 45000 });

  async function connected(previous: number) {
    for (let i = 0; i < 100 && hello === previous; i++) await Bun.sleep(100);
    const machine = nodes.list()[0];
    const ready = hello > previous && machine?.online && machine.platform === 'win32' && machine.home === home;
    console.log({ hello, ready, platform: machine?.platform });
    assert(ready, 'Node не готова');
    assert.deepEqual(machine.harnesses, ['codex']);
    return machine.id;
  }

  try {
    const { code } = nodes.issue('demo');
    const pair = await cli(['pair', String(server.url)], code + '\n').exited;
    console.log({ pair });
    assert.equal(pair, 0);
    let agent = cli(['run']);
    try {
      const id = await connected(0);
      const duplicate = cli(['run']);
      assert.equal(await duplicate.exited, 1);
      assert((await duplicate.stderr.text()).includes('Node уже запущена'), 'Второй агент не отклонён');

      const turn = nodes.turn(id, 1, 'codex');
      async function deliver(text: string, disconnectAfterAcceptance = false) {
        const events: string[] = [];
        const result = turn({
          folder, model: 'demo', reasoning: null, resumeId: null, mcpRole: 'worker',
          stop: new AbortController().signal, interrupt: new AbortController().signal,
          onDispatching() { events.push('dispatch'); },
          onSessionId(value) { events.push(value); },
          onAccepted() {
            events.push('accepted');
            if (disconnectAfterAcceptance) queueMicrotask(drop);
          },
          onEvent(event) {
            if (event.method === 'item/completed') events.push(event.params.item.text);
          },
        }, text, []);
        if (disconnectAfterAcceptance) {
          await assert.rejects(result, /Связь с машиной потеряна/);
          assert.deepEqual(events, ['dispatch', 'codex-thread', 'accepted']);
          return;
        }
        assert(await result);
        assert.deepEqual(events, ['dispatch', 'codex-thread', 'accepted', 'ANSWER ' + text]);
      }
      await deliver('first');
      assert.equal(readFileSync(join(folder,'eof.log'),'utf8'), 'closed\n', 'Expected EOF after completed turn');
      console.log({ completedTurnClosedStdin: true });
      console.log({ delivered: true, duplicateAgentRejected: true });

      const previous = hello;
      await deliver('LONG', true);
      const replay = start;
      assert.equal(JSON.parse(replay).text, 'LONG');
      assert.equal(await connected(previous), id);
      assert(link!.send(replay) > 0);
      await deliver('reconnected');
      const beforeRestart = hello;
      agent.kill();
      await agent.exited;
      for (let i = 0; i < 100 && nodes.list()[0]?.online; i++) await Bun.sleep(50);
      assert.equal(nodes.list()[0]?.online, false);
      agent = cli(['run']);
      assert.equal(await connected(beforeRestart), id);

      // Replay the exact start before a fresh turn in the same Session.
      // An accepted duplicate would occupy the Session or append an extra call.
      assert(link!.send(replay) > 0);
      await deliver('restarted');
      const calls = await Bun.file(join(folder, 'calls.log')).text();
      assert.deepEqual(calls.trim().split('\n').map(line => JSON.parse(line).text),
        ['first', 'LONG', 'reconnected', 'restarted']);
      console.log({ cwd: true, reconnected: true, restarted: true, duplicateIgnored: true });

      nodes.revoke(id);
      assert.equal(nodes.list().length, 0);
      assert.equal(await agent.exited, 1);
      assert(denied && (await agent.stderr.text()).includes('Host отказал в доступе'));
      console.log({ revoked: true });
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
  const stubborn = spawnHarness([process.execPath, '-e', 'setInterval(()=>{},1000)'], home, {
    stop: new AbortController().signal, interrupt: new AbortController().signal,
  });
  const fallback = setTimeout(() => stubborn.child.kill(), 6000);
  try {
    const started = Date.now();
    await stubborn.close(true);
    assert(Date.now() - started < 5500, 'CLI ignored EOF and was not stopped');
    assert(stubborn.child.exitCode !== null || stubborn.child.signalCode !== null);
  } finally { clearTimeout(fallback); }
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

// Observe the real Bun process tree, then independently exercise an inherited
// pipe that stays open. Windows can reap the entire first tree at CLI exit.
async function inheritedPipes(home:string) {
  const node = Bun.which('node');
  assert(node);
  await Bun.write(join(home,'pipe-app.cjs'), `
    const fs = require('node:fs');
    setInterval(() => {
      if (fs.existsSync('release-child')) {
        fs.writeFileSync('child-done','');
        process.exit(0);
      }
      fs.appendFileSync('heartbeat','.');
      if (fs.existsSync('cli-exit') && !fs.existsSync('sent')) {
        fs.writeFileSync('sent','');
        fs.writeSync(1,JSON.stringify({method:'child/alive'})+'\\n');
      }
      if (fs.existsSync('probe')) fs.writeFileSync('alive','yes');
    },50);
    setTimeout(()=>process.exit(1),12000);
  `);
  await Bun.write(join(home,'pipe-cli.cjs'), `
    const fs = require('node:fs');
    require('node:child_process').spawn(process.execPath,[require('node:path').join(__dirname,'pipe-app.cjs')],{stdio:['ignore','inherit','inherit']});
    process.stdin.resume();
    process.stdin.on('end',()=>process.exit(0));
    const ready = setInterval(()=>{
      if (!fs.existsSync('heartbeat')) return;
      clearInterval(ready);
      console.log(JSON.stringify({method:'turn/completed'}));
    },20);
  `);
  const run = spawnHarness([node,'pipe-cli.cjs'],home,{
    stop:new AbortController().signal,interrupt:new AbortController().signal,
  });
  const ready = Promise.withResolvers<string>();
  const {done} = jsonRpc(run.child.stdout, message=>run.write(message),{
    outputClosed:run.outputClosed, onMessage:message=>ready.resolve(message.method),
  });
  const limit = Promise.withResolvers<void>();
  const timer = setTimeout(()=>limit.reject(Error('Windows CLI pipe deadline')),6000);
  try {
    assert.equal(await Promise.race([ready.promise,limit.promise]),'turn/completed');
    await Promise.race([run.close(true).then(()=>done),limit.promise]);
    assert.equal(run.child.exitCode,0);
    await Bun.write(join(home,'probe'),'check');
    for (let i=0; i<40 && !existsSync(join(home,'alive')); i++) await Bun.sleep(50);
    console.log({cliExited:true, rpcClosed:true, bunDescendantAlive:existsSync(join(home,'alive'))});
  } finally {
    clearTimeout(timer);
    await Bun.write(join(home,'release-child'),'');
    await run.close();
  }

  // The observer owns the test lifetime. Both CLI and app inherit stdout
  // directly. An extra frame proves that the writer survived the CLI exit.
  await Bun.write(join(home,'observer.cjs'), `
    const fs = require('node:fs');
    const cli = require('node:child_process').spawn(process.execPath,[require('node:path').join(__dirname,'pipe-cli.cjs')],{
      stdio:['pipe','inherit','inherit']
    });
    cli.on('exit',code=>fs.writeFileSync('cli-exit',String(code)));
    const timer = setInterval(()=>{
      if (fs.existsSync('heartbeat') && !cli.stdin.writableEnded) cli.stdin.end();
      if (fs.existsSync('child-done')) clearInterval(timer);
    },50);
    setTimeout(()=>process.exit(1),15000).unref();
  `);
  const isolated = join(home,'observer');
  mkdirSync(isolated);
  const observer = Bun.spawn([node,join(home,'observer.cjs')],{
    cwd:isolated,stdout:'pipe',stderr:'inherit',stdin:'ignore',
  });
  const file = (name:string)=>join(isolated,name);
  const exited = new AbortController();
  const inherited = Promise.withResolvers<string>();
  const rpc = jsonRpc(observer.stdout,()=>{},{
    outputClosed:exited.signal, onMessage:message=> {
      if (message.method === 'child/alive') inherited.resolve(message.method);
    },
  });
  try {
    for (let i=0; i<80 && !existsSync(file('cli-exit')); i++) await Bun.sleep(50);
    assert.equal(readFileSync(file('cli-exit'),'utf8'),'0');
    assert.equal(await Promise.race([inherited.promise,Bun.sleep(1500)]),'child/alive');
    exited.abort();
    assert(await Promise.race([rpc.done,Bun.sleep(1500)]),'reader waited for descendant EOF');
    await Bun.write(file('probe'),'check');
    for (let i=0; i<40 && !existsSync(file('alive')); i++) await Bun.sleep(50);
    assert(existsSync(file('alive')),'descendant stopped');
    console.log({cliExited:true, rpcClosed:true, inheritedPipeOpen:true, descendantAliveAfterFinish:true});
  } finally {
    await Bun.write(file('release-child'),'');
    await Promise.race([observer.exited,Bun.sleep(3000)]);
    if (observer.exitCode === null) observer.kill();
    await observer.exited;
  }
  assert(existsSync(file('child-done')),'fixture cleanup');
}
