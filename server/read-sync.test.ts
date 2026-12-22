import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAuth } from './auth';
import { openDatabase, writeEvent } from './database';

test('два устройства разделяют прочтение, после обрыва Host восстанавливает точный остаток', async () => {
  const home = mkdtempSync(join(tmpdir(), 'read-sync-'));
  const folder = join(home, '.secretary');
  mkdirSync(folder);
  const db = openDatabase(join(folder, 'secretary.sqlite'));
  for (const dir of [folder, home]) {
    db.query("INSERT INTO sessions(harness,model,folder,status) VALUES ('claude','opus',?,'idle')").run(dir);
  }
  const old = writeEvent(db, 2, {type:'result', result:'архив'});
  db.close();
  const auth = openAuth(folder);
  const tokens = ['phone', 'web'].map(name => auth.pair(auth.createCode(), name));
  const sockets: WebSocket[] = [];
  let proc: ReturnType<typeof Bun.spawn>;
  async function start() {
    const child = Bun.spawn([process.execPath, '-e', `
      import { adapters } from ${JSON.stringify(join(import.meta.dir, 'adapters.ts'))};
      adapters.claude = async options => {
        options.onSessionId('test');
        options.onDispatching();
        options.onAccepted();
        options.onEvent({type:'result', result:'ответ'});
        return true;
      };
      await import(${JSON.stringify(join(import.meta.dir, 'index.ts'))});
    `], {cwd:home, stdout:'pipe', stderr:'inherit', env:{
      HOME:home, SECRETARY_PORT:'0', SECRETARY_MCP_PORT:'0', SECRETARY_PREVIEW_PORT:'0',
    }});
    proc = child;
    const {value} = await child.stdout.getReader().read();
    return new URL(new TextDecoder().decode(value).match(/http:\/\/[^\s]+/)![0]);
  }
  function connect(url: URL, token: string) {
    const socket = new WebSocket(`ws://${url.host}/ws`, {headers:{cookie:'secretary='+token, origin:url.origin}});
    sockets.push(socket);
    const events: any[] = [];
    let wake: () => void;
    socket.onmessage = event => { events.push(JSON.parse(event.data)); wake?.(); };
    async function next(type: string) {
      while (true) {
        const index = events.findIndex(event => event.type === type);
        if (index >= 0) return events.splice(index, 1)[0];
        await new Promise<void>(resolve => { wake = resolve; });
      }
    }
    return {events, next, send: (cmd: object) => socket.send(JSON.stringify(cmd))};
  }
  try {
    const url = await start();
    const a = connect(url, tokens[0]), b = connect(url, tokens[1]);
    const {replyHost, readSync} = await a.next('hello');
    expect(readSync).toBe(true);
    expect((await b.next('hello')).replyHost).toBe(replyHost);
    async function counts(expected: object) {
      for (const client of [a,b]) expect((await client.next('unreadCounts')).counts).toEqual(expected);
    }
    await counts({});
    for (const [id, expected] of [[2,{2:1}], [2,{2:2}], [1,{1:1,2:2}]] as const) {
      a.send({type:'send', id, text:'вопрос'});
      await a.next('reply');
      await counts(expected);
    }
    const cursors = a.events.filter(e => e.message?.kind === 'agent').map(e => e.message.cursor);
    expect(cursors).toHaveLength(3);
    const [first, cursor, main] = cursors;
    const ack = {type:'replySeen', cursor, sessionId:2, replyHost};
    for (const bad of [{sessionId:1}, {replyHost:'other'}, {replyHost:undefined}, {cursor:old}, {sessionId:'2'}]) {
      b.send({...ack, ...bad});
      await b.next('error');
    }
    b.send(ack);
    await b.next('reply');
    for (const client of [a,b]) expect(await client.next('replySeen')).toEqual({type:'replySeen', sessionId:2, cursor});
    await counts({1:1,2:1});
    b.send(ack);
    await b.next('reply');
    expect(await b.next('secretary_reply')).toEqual({type:'secretary_reply', cursor:main, text:'ответ'});
    b.send({type:'replySeen', cursor:main});
    await b.next('reply');
    for (const client of [a,b]) expect(await client.next('replySeen')).toEqual({type:'replySeen', sessionId:1, cursor:main});
    await counts({2:1});
    a.send({type:'replies', after:0});
    expect(await a.next('reply')).toMatchObject({items:[], through:main});
    proc!.kill();
    await proc!.exited;
    const restored = connect(await start(), tokens[0]);
    expect(await restored.next('hello')).toMatchObject({replyHost, replyCursor:main});
    expect((await restored.next('unreadCounts')).counts).toEqual({2:1});
    restored.send({...ack, cursor:first});
    expect((await restored.next('unreadCounts')).counts).toEqual({});
  } finally {
    for (const socket of sockets) socket.close();
    proc!.kill();
    await proc!.exited;
    rmSync(home, {recursive:true, force:true});
  }
}, 30_000);
