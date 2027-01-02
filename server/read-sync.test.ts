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
      adapters.claude = async (options,text) => {
        options.onSessionId('test');
        options.onDispatching();
        options.onAccepted();
        if (text.includes('следующий')) {
          await Bun.write('accepted','');
          while (!await Bun.file('complete').exists()) await Bun.sleep(10);
        }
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
    expect((await fetch(new URL('/ws',url))).status).toBe(401);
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
    for (const client of [a,b]) expect(await client.next('replySeen')).toMatchObject({type:'replySeen', sessionId:2, cursor, seenAt:expect.any(Number)});
    await counts({1:1,2:1});
    b.send(ack);
    await b.next('reply');
    // Both sockets are connected, but neither acknowledged the visible area.
    expect(await b.next('secretary_reply')).toEqual({type:'secretary_reply', cursor:main, confirmed:true, text:'ответ'});
    const diagnostic={type:'notificationDiagnostic',replyHost,id:1,cursor:main,device:'android',reason:'shown'};
    for (const bad of [{id:2},{cursor:first},{replyHost:'other'},{device:'unknown'},{reason:'PRIVATE_MESSAGE'}]) {
      b.send({...diagnostic,...bad});
      await b.next('error');
    }
    b.send({...diagnostic,text:'PRIVATE_MESSAGE'});
    await b.next('reply');
    const historyCommand={type:'notificationDiagnostics',id:1,cursor:main,replyHost};
    a.send(historyCommand);
    const diagnosticResult=await a.next('reply');
    expect(diagnosticResult).toMatchObject({delivery:'unknown',seenAt:null});
    expect(diagnosticResult.events.map((e:any)=>e.reason)).toEqual(['published','shown']);
    expect(JSON.stringify(diagnosticResult)).not.toContain('PRIVATE_MESSAGE');
    b.send({type:'replySeen', cursor:main});
    const {seenAt}=await b.next('reply');
    expect(seenAt).toBeNumber();
    for (const client of [a,b]) expect(await client.next('replySeen')).toMatchObject({type:'replySeen', sessionId:1, cursor:main, seenAt:expect.any(Number)});
    await counts({2:1});
    a.send({type:'replySeen',cursor:main,sessionId:1,replyHost});
    expect((await a.next('reply')).seenAt).toBe(seenAt);
    a.send({type:'read',id:1});
    const page=await a.next('reply');
    expect(page.messages.find((m:any)=>m.cursor===main).seenAt).toBe(seenAt);
    expect(page.messages.find((m:any)=>m.kind==='user')).toMatchObject({savedAt:expect.any(Number),acceptedAt:expect.any(Number)});
    a.send({type:'replies', after:0});
    expect(await a.next('reply')).toMatchObject({items:[], through:main});
    // The phone asks for catch-up while the browser is rendering this answer.
    a.send({type:'send', id:1, text:'следующий'});
    await a.next('reply');
    while (!await Bun.file(join(home,'accepted')).exists()) await Bun.sleep(10);
    b.send({type:'setExperimentalMode', enabled:true});
    await b.next('reply');
    for (const client of [a,b]) expect(await client.next('experimentalMode')).toMatchObject({enabled:true});
    await counts({2:1});
    await Bun.write(join(home,'complete'),'');
    await counts({1:1,2:1});
    const visible = a.events.filter(e=>e.message?.kind==='agent').at(-1).message.cursor;
    for (const client of [a,b]) {
      const finals = client.events.filter(e=>e.message?.kind==='agent' && e.message.cursor>main);
      expect(finals.map(e=>e.message)).toMatchObject([{cursor:visible,text:'ответ',cleanVisible:true}]);
    }
    b.send({type:'replies',after:main});
    await Bun.sleep(50);
    a.send({type:'replySeen',cursor:visible,sessionId:1,replyHost});
    await a.next('reply');
    expect(await b.next('reply')).toMatchObject({items:[],through:visible});
    await counts({2:1});
    proc!.kill();
    await proc!.exited;
    // Older Hosts recorded call turns in the same notification journal as chat replies.
    const history = openDatabase(join(folder, 'secretary.sqlite'));
    const record = (result: string, callId?: string) => {
      const cursor = writeEvent(history, 1, {type:'result', result, callId});
      history.query('INSERT INTO secretary_replies (cursor, seen) VALUES (?, 0)').run(cursor);
      return cursor;
    };
    const chat = record('в чате');
    const calls = Array.from({length:5}, () => record('в звонке', 'call'));
    const last = calls.at(-1)!;
    history.query('DELETE FROM call_turns WHERE event_id = ?').run(last);
    history.close();

    const restored = connect(await start(), tokens[0]);
    expect(await restored.next('hello')).toMatchObject({replyHost, replyCursor:last});
    expect((await restored.next('unreadCounts')).counts).toEqual({1:1,2:1});
    restored.send({type:'replyStates',replyHost,cursors:[main,visible,first,last]});
    expect((await restored.next('reply')).seen).toEqual([main,visible]);
    restored.send({type:'replyStates',replyHost:'other',cursors:[main]});
    await restored.next('error');
    restored.send(historyCommand);
    expect((await restored.next('reply')).seenAt).toBe(seenAt);
    restored.send({type:'replies', after:main});
    expect(await restored.next('reply')).toMatchObject({items:[{cursor:chat, text:'в чате'}], through:last, hasMore:false});
    restored.send({type:'replySeen', cursor:last});
    await restored.next('error');
    restored.send({type:'replySeen', cursor:chat});
    expect(await restored.next('replySeen')).toMatchObject({cursor:chat, sessionId:1});
    expect((await restored.next('unreadCounts')).counts).toEqual({2:1});
    const check = openDatabase(join(folder, 'secretary.sqlite'));
    expect(check.query('SELECT cursor FROM secretary_replies WHERE session_id = 1 AND seen = 0 ORDER BY cursor').values())
      .toEqual(calls.map(cursor => [cursor]));
    check.close();
    restored.send({...ack, cursor:first});
    expect((await restored.next('unreadCounts')).counts).toEqual({});
  } finally {
    for (const socket of sockets) socket.close();
    proc!.kill();
    await proc!.exited;
    rmSync(home, {recursive:true, force:true});
  }
}, 30_000);
