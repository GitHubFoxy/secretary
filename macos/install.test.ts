import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Nodes } from '../server/nodes';
import { setup } from './install';

async function until(check: () => boolean) {
  const end = Date.now() + 7000;
  while (!check()) {
    if (Date.now() >= end) throw Error('Нет ожидаемого состояния Node');
    await Bun.sleep(25);
  }
}

test('Mac Connect: установка, сопряжение, запуск по plist, один локальный ответ и отзыв', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'Mac & Test ')));
  const root = join(home, 'Library/Application Support/Secretary Connect');
  const plist = join(home, 'Library/LaunchAgents/ru.scrtrbot.secretary-node.plist');
  const agent = join(root, 'node-agent.ts');
  const db = new Database(':memory:');
  const nodes = new Nodes(db, () => {});
  const host = Bun.serve<string>({
    hostname: '127.0.0.1', port: 0,
    fetch(req, server) {
      if (new URL(req.url).pathname === '/node/pair') return nodes.pair(req);
      const id = nodes.authorize(req);
      if (!id) return new Response(null, {status: 401});
      if (!server.upgrade(req, {data:id})) return new Response(null, {status: 400});
    },
    websocket: {
      open(ws) { nodes.connect(ws.data, ws); },
      message(ws, frame) { nodes.receive(ws.data, ws, frame); },
      close(ws) { nodes.disconnect(ws.data, ws); },
    },
  });
  const children: Bun.Subprocess[] = [];
  try {
    await setup('install', home);
    expect(existsSync(join(root, 'node-permissions-worker.ts'))).toBe(true);
    expect(existsSync(join(root, 'mcp-exec.ts'))).toBe(true);
    await expect(setup('install', home)).rejects.toThrow();
    await expect(setup('login-on', home)).rejects.toThrow();
    const { code } = nodes.issue('Test Mac');
    const pair = Bun.spawn([process.execPath, agent, 'pair', host.url.origin], {
      env: {HOME:home, PATH:home}, stdin:new Blob([code]), stdout:'pipe', stderr:'pipe', cwd:root,
    });
    children.push(pair);
    expect(await pair.exited).toBe(0);
    expect((await pair.stdout.text() + await pair.stderr.text()).includes(code)).toBe(false);
    expect(statSync(join(home,'.secretary/node.json')).mode & 0o777).toBe(0o600);
    expect(existsSync(plist)).toBe(false);
    expect(nodes.list()[0].online).toBe(false);
    const fake = join(import.meta.dir, '../tests/machines/machines-cli.ts');
    writeFileSync(join(home, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, {mode:0o700});
    await setup('login-on', home, { PATH: home });
    await expect(setup('login-on', home)).rejects.toThrow();
    const parse = Bun.spawnSync(['python3','-I','-B','-c',
      'import plistlib,json,sys; print(json.dumps(plistlib.load(open(sys.argv[1],"rb"))))',plist]);
    expect(parse.success).toBe(true);
    const plan = JSON.parse(parse.stdout.toString());
    expect(plan.EnvironmentVariables.PATH.split(':')[0]).toBe(home);
    expect(plan.EnvironmentVariables.HOME).toBe(home);
    expect(plan.WorkingDirectory).toBe(root);
    expect(plan.Label).toBe('ru.scrtrbot.secretary-node');
    expect(plan.RunAtLoad).toBe(true);
    expect(plan.KeepAlive).toBeUndefined();
    expect(plan.ProgramArguments).toEqual([process.execPath, agent, 'run']);
    expect(plan.EnvironmentVariables.SECRETARY_HARNESSES).toBe('claude');
    expect(JSON.stringify(plan).includes(code)).toBe(false);
    const launch = () => {
      const child = Bun.spawn(plan.ProgramArguments, {cwd:plan.WorkingDirectory, env:plan.EnvironmentVariables,
        stdin:'ignore', stdout:'ignore', stderr:'ignore'});
      children.push(child);
      return child;
    };
    const proc = launch();
    await until(() => nodes.list()[0].online);
    const id = nodes.list()[0].id;
    const duplicate = launch();
    await until(() => duplicate.exitCode !== null);
    expect(duplicate.exitCode).toBe(1);
    await setup('login-off', home);
    expect(existsSync(plist)).toBe(false);
    expect(proc.exitCode).toBeNull();
    const signal = new AbortController().signal;
    const answers: string[] = [];
    let accepted = 0;
    const ok = await nodes.turn(id, 1, 'claude')({
      folder:home, model:'fixture', reasoning:null, resumeId:null, stop:signal, interrupt:signal,
      onDispatching() {}, onAccepted() { accepted++; }, onSessionId() {},
      onEvent(e) { if (e.type === 'result') answers.push(e.result); },
    }, 'PING', []);
    expect(ok).toBe(true);
    expect(accepted).toBe(1);
    expect(answers).toEqual(['ANSWER PING']);
    nodes.revoke(id);
    expect(nodes.list()).toHaveLength(0);
    await until(() => proc.exitCode !== null);
    expect(proc.exitCode).toBe(1);
    const revoked = launch();
    await until(() => revoked.exitCode !== null);
    expect(revoked.exitCode).toBe(1);
    expect(JSON.parse(readFileSync(join(home,'calls.log'),'utf8'))).toEqual({text:'PING',cwd:home});
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    await Promise.all(children.map(child => child.exited));
    host.stop(true);
    db.close();
    rmSync(home, {recursive:true, force:true});
  }
}, 25000);

test('Mac Connect: чужой LaunchAgent остаётся на месте', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mac-existing-'));
  const dir = join(home, 'Library/LaunchAgents');
  const plist = join(dir, 'ru.scrtrbot.secretary-node.plist');
  try {
    mkdirSync(dir, {recursive:true});
    writeFileSync(plist, 'existing');
    for (const action of ['install','login-on','login-off']) await expect(setup(action, home)).rejects.toThrow();
    expect(readFileSync(plist,'utf8')).toBe('existing');
  } finally { rmSync(home, {recursive:true,force:true}); }
});
