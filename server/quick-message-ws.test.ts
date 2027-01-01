import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from './database';

async function startApp(seed?: (db: Database) => void) {
  const home = mkdtempSync(join(tmpdir(), 'quick-ws-'));
  const root = join(home, '.secretary');
  mkdirSync(root);
  const db = openDatabase(join(root, 'secretary.sqlite'));
  db.run("INSERT INTO sessions (id,parent_id,harness,model,folder,status) VALUES (1,NULL,'codex','test',?,'idle')", [root]);
  seed?.(db);
  db.close();
  writeFileSync(join(home, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, 'test-fixtures', 'fake-codex.ts')}" "$@"\n`);
  chmodSync(join(home, 'codex'), 0o755);
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'index.ts')], {
    cwd: home,
    env: { ...process.env, PATH: home, HOME: home, SECRETARY_PORT: '0', SECRETARY_MCP_PORT: '0', SECRETARY_PREVIEW_PORT: '0', FAKE_CODEX_STEER_DELAY_MS: '500' },
    stdout: 'pipe', stderr: 'inherit',
  });
  const sockets: WebSocket[] = [];
  const { value } = await proc.stdout.getReader().read();
  const url = new URL(new TextDecoder().decode(value).match(/http:\/\/[^\s]+/)![0]);
  const auth = new Database(join(root, 'auth.sqlite'));
  const token = 'c'.repeat(64);
  auth.run('INSERT INTO devices VALUES (?)', [createHash('sha256').update(token).digest('hex')]);
  const desktop = 'd'.repeat(64);
  auth.run('INSERT INTO devices VALUES (?)', [createHash('sha256').update(desktop).digest('hex')]);
  auth.close();
  async function connect(credential = token) {
    const socket = new WebSocket(`ws://${url.host}/ws`, { headers: { origin: url.origin, cookie: `secretary=${credential}` } });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = reject; });
    const events: any[] = [];
    let wake: (() => void) | undefined;
    socket.onmessage = event => { events.push(JSON.parse(event.data)); wake?.(); };
    async function next(predicate: (event: any) => boolean, ms = 8000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const index = events.findIndex(predicate);
        if (index >= 0) return events.splice(index, 1)[0];
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('ws timeout')), Math.max(1, end - Date.now()));
          wake = () => { clearTimeout(timer); resolve(); };
        });
      }
      throw new Error('ws timeout');
    }
    const send = (cmd: object) => socket.send(JSON.stringify(cmd));
    let readId = 0;
    async function read() {
      const requestId = 'read-' + (++readId);
      send({ type: 'read', id: 1, requestId });
      return next(event => event.type === 'reply' && event.requestId === requestId);
    }
    return { socket, next, send, read };
  }
  return {
    root,
    desktop,
    connect,
    async stop() {
      for (const socket of sockets) socket.close();
      proc.kill();
      await proc.exited;
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test('WS reconnect: фото и текст до ACK доставляются в тот же тред без дублей', async () => {
  const app = await startApp();
  try {
    const photo = { type: 'image/png', data: 'iVBORw0KGgo=' };
    const firstKey = crypto.randomUUID();
    const secondKey = crypto.randomUUID();
    const first = await app.connect();
    await first.next(event => event.type === 'hello');
    first.send({ type: 'send', id: 1, text: 'LONG фото', images: [photo], files: [], clientMessageId: firstKey, requestId: 'send-1' });
    await first.next(event => event.type === 'reply' && event.requestId === 'send-1');
    await first.next(event => event.type === 'message' && event.message?.kind === 'user' && event.message.clientMessageId === firstKey);
    first.send({ type: 'send', id: 1, text: 'уточнение', images: [], files: [], mode: 'steer', clientMessageId: secondKey, requestId: 'send-2' });
    await first.next(event => event.type === 'reply' && event.requestId === 'send-2');
    first.socket.close();
    const second = await app.connect();
    await second.next(event => event.type === 'hello');
    const pendingPage = await second.read();
    expect(pendingPage.queue.filter((item: any) => item.clientMessageId === secondKey)).toHaveLength(1);
    expect(pendingPage.messages.filter((message: any) => message.clientMessageId === secondKey)).toHaveLength(0);
    await second.next(event => event.type === 'message' && event.message?.kind === 'user' && event.message.clientMessageId === secondKey);
    let page: any;
    const end = Date.now() + 3000;
    do {
      page = await second.read();
      if (page.queue.length === 0 && page.messages.filter((m: any) => m.kind === 'user').length === 2) break;
      await Bun.sleep(20);
    } while (Date.now() < end);
    expect(page.queue).toEqual([]);
    expect(page.messages.filter((m: any) => m.kind === 'user').map((m: any) => m.text)).toEqual(['LONG фото', 'уточнение']);
    second.socket.close();
    const third = await app.connect();
    await third.next(event => event.type === 'hello');
    const finalPage = await third.read();
    expect(finalPage.queue).toEqual([]);
    expect(finalPage.messages.filter((m: any) => m.kind === 'user' && [firstKey, secondKey].includes(m.clientMessageId))).toHaveLength(2);
    const calls = readFileSync(join(app.root, 'calls.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const steers = readFileSync(join(app.root, 'steer.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(calls).toHaveLength(1);
    expect(calls[0].thread).toBe('codex-thread');
    expect(steers).toEqual([{ threadId: 'codex-thread', expectedTurnId: 'turn-1', input: [{ type: 'text', text: 'уточнение', text_elements: [] }] }]);
  } finally {
    await app.stop();
  }
}, 20_000);

test('WS потеря ответа и повтор UUID при старом отчёте не дублирует уточнение', async () => {
  const oldReport = '[report #42 codex /tmp] старый отчёт';
  const app = await startApp(db => {
    const now = Date.now();
    db.run('INSERT INTO pending_messages (session_id, urgent, text, images, voice, launch_failures) VALUES (1, 0, ?, ?, 0, 1)', [
      oldReport,
      JSON.stringify({ images: [], files: [], receivedAt: now, ownerInput: false, mode: 'steer', system: false, callReport: false, retryAt: now + 60_000 }),
    ]);
  });
  let admin: Database | undefined;
  try {
    admin = new Database(join(app.root, 'secretary.sqlite'));
    admin.run('UPDATE pending_messages SET launch_failures = 0, images = json_remove(images, \'$.retryAt\') WHERE session_id = 1 AND text = ?', [oldReport]);
    const photo = { type: 'image/png', data: 'iVBORw0KGgo=' };
    const firstKey = crypto.randomUUID();
    const secondKey = crypto.randomUUID();
    const first = await app.connect();
    await first.next(event => event.type === 'hello');
    first.send({ type: 'send', id: 1, text: 'LONG фото', images: [photo], files: [], immediate: true, clientMessageId: firstKey, requestId: 'send-photo' });
    await first.next(event => event.type === 'reply' && event.requestId === 'send-photo');
    await first.next(event => event.type === 'message' && event.message?.kind === 'user' && event.message.clientMessageId === firstKey);
    const before = await first.read();
    expect(before.queue.some((item: any) => item.text === oldReport)).toBe(true);
    const retryCommand = { type: 'send', id: 1, text: 'уточнение', images: [], files: [], mode: 'steer', clientMessageId: secondKey };
    first.send({ ...retryCommand, requestId: 'lost-send' });
    first.socket.close();
    let processed = false;
    for (const end = Date.now() + 5000; Date.now() < end;) {
      if ((admin.query('SELECT COUNT(*) AS n FROM message_receipts WHERE id = ?').get(secondKey) as { n: number }).n === 1) { processed = true; break; }
      await Bun.sleep(10);
    }
    expect(processed).toBe(true);
    const second = await app.connect();
    await second.next(event => event.type === 'hello');
    const pending = await second.read();
    expect(pending.queue.filter((item: any) => item.clientMessageId === secondKey)).toHaveLength(1);
    expect(pending.queue.some((item: any) => item.text === oldReport)).toBe(true);
    expect(pending.messages.filter((message: any) => message.clientMessageId === secondKey)).toHaveLength(0);
    second.send({ ...retryCommand, requestId: 'retry-send' });
    await second.next(event => event.type === 'reply' && event.requestId === 'retry-send');
    await second.next(event => event.type === 'message' && event.message?.kind === 'user' && event.message.clientMessageId === secondKey);
    await Bun.sleep(100);
    const after = await second.read();
    expect(after.messages.filter((m: any) => m.kind === 'user' && m.clientMessageId === secondKey)).toHaveLength(1);
    second.send({ type: 'stop', id: 1, requestId: 'stop-1' });
    await second.next(event => event.type === 'reply' && event.requestId === 'stop-1');
    second.socket.close();
    const third = await app.connect();
    await third.next(event => event.type === 'hello');
    const finalPage = await third.read();
    expect(finalPage.queue).toEqual([]);
    expect(finalPage.messages.filter((m: any) => m.kind === 'user' && m.clientMessageId === secondKey)).toHaveLength(1);
    expect(finalPage.messages.filter((m: any) => m.kind === 'user' && m.clientMessageId === firstKey)).toHaveLength(1);
    expect((admin.query('SELECT COUNT(*) AS n FROM events WHERE session_id = 1 AND json_extract(json, \'$.type\') = \'user\' AND json_extract(json, \'$.clientMessageId\') = ?').get(secondKey) as { n: number }).n).toBe(1);
    expect((admin.query('SELECT COUNT(*) AS n FROM pending_messages WHERE session_id = 1').get() as { n: number }).n).toBe(0);
    const steers = readFileSync(join(app.root, 'steer.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(steers).toHaveLength(1);
    expect(steers[0].input[0].text).toBe('уточнение');
    const calls = readFileSync(join(app.root, 'calls.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(calls[0].text).toContain('LONG фото');
    expect(calls.some(call => call.text.includes('уточнение'))).toBe(false);
  } finally {
    admin?.close();
    await app.stop();
  }
}, 20_000);

test('WS androidTrustScope привязан к авторизации и ключ для ПК доступен только при remote',async()=>{
  const app = await startApp();
  try {
    const phone = await app.connect();
    const pc = await app.connect(app.desktop);
    const hello = await phone.next(e=>e.type==='hello');
    const scope = hello.androidTrustScope;
    expect(hello.androidTurnRevocation).toBe(true);
    expect(scope).toMatch(/^[0-9a-f]{64}$/);
    expect(hello.failureProfile).toMatch(/^[0-9a-f]{64}$/);
    expect(hello.failureProfile).not.toBe(scope);
    const {androidTrustScope:pcScope, failureProfile:pcProfile} = await pc.next(e=>e.type==='hello');
    expect(pcProfile).not.toBe(hello.failureProfile);
    expect(pcScope).not.toBe(scope);
    expect(await (await app.connect()).next(e=>e.type==='hello')).toMatchObject({
      androidTrustScope:scope, failureProfile:hello.failureProfile,
    });
    const status = async (remote:boolean) => {
      pc.send({type:'androidTrustedStatus',requestId:'status'});
      expect(await pc.next(e=>e.requestId==='status')).toEqual({type:'reply',requestId:'status',remote,...(remote && {registration:expect.any(String)})});
    };
    await status(false);
    const state = {type:'androidState',protocol:4,installed:[],allApps:true,trusted:true,turnRevocation:true,remote:true,scope};
    phone.send({...state,scope:pcScope,requestId:'bad'});
    expect((await phone.next(e=>e.requestId==='bad')).type).toBe('error');
    phone.send({...state,requestId:'ok'});
    expect((await phone.next(e=>e.requestId==='ok')).type).toBe('reply');
    await status(true);
    phone.send({type:'androidState',installed:null,requestId:'off'});
    await phone.next(e=>e.requestId==='off');
    await status(false);
  } finally { await app.stop(); }
});

test('Отозванный WS исключён из рассылки до первой входящей команды',async()=>{
  const app=await startApp();
  try {
    const owner=await app.connect();
    await owner.next(e=>e.type==='hello');
    const token='d'.repeat(64);
    const hash=createHash('sha256').update(token).digest('hex');
    const auth=new Database(join(app.root,'auth.sqlite'));
    auth.run('INSERT INTO devices VALUES (?)',[hash]);
    const client=await app.connect(token);
    await client.next(e=>e.type==='approvals');
    const closed=Promise.withResolvers<number>();
    client.socket.onclose=e=>closed.resolve(e.code);
    client.socket.onmessage=()=>closed.resolve(-1);
    auth.run('DELETE FROM devices WHERE token=?',[hash]);
    auth.close();
    owner.send({type:'setFastMode',enabled:true,requestId:'enable'});
    await owner.next(e=>e.type==='reply' && e.requestId==='enable');
    expect(await closed.promise).toBe(1008);
  } finally {await app.stop();}
});
test('ownerMemoryPreview · явный выбор текста, сверка сокета, подтверждение и отмена',async()=>{
  const app=await startApp();
  try {
    const owner=await app.connect(), other=await app.connect();
    const card=async(text:string)=>{
      const requestId=crypto.randomUUID();
      owner.send({type:'ownerMemoryPreview',requestId,text});
      return (await owner.next(m=>m.requestId===requestId)).card;
    };
    const decide=async(client:typeof owner,token:string,confirm:boolean)=>{
      const requestId=crypto.randomUUID();
      client.send({type:'memoryDecision',requestId,token,confirm});
      return client.next(m=>m.requestId===requestId);
    };
    const text='Не дублировать отчёты';
    const a=await card(text);
    expect(a).toMatchObject({type:'ownerMemory',value:text});
    expect((await decide(other,a.token,true)).type).toBe('error');
    expect((await decide(owner,a.token,false)).message).toContain('отменено');
    const b=await card(text);
    expect((await decide(owner,b.token,true)).message).toBe('Запомнил.');
    expect((await decide(owner,b.token,true)).type).toBe('error');
    expect((await card(text)).message).toContain('уже есть');
    expect((await card('Забудь цвет: синий')).value).toBe('Забудь цвет: синий');
  } finally {await app.stop();}
},20000);

test('Память · возврат карточки после разрыва, отказ и однократное подтверждение',async()=>{
  const app=await startApp();
  try {
    let owner=await app.connect();
    async function ask(type:string,fields:object) {
      const requestId=crypto.randomUUID();
      owner.send({type,requestId,...fields});
      return owner.next(m=>m.requestId===requestId);
    }
    const text='Запомни: тестовый формат — ромб. Остальное не сохраняй';
    for (const confirm of [false,true]) {
      owner.send({type:'send',id:1,text,clientMessageId:crypto.randomUUID()});
      const card=await owner.next(m=>m.type==='ownerMemory');
      expect(card.value).toBe('тестовый формат — ромб');
      const token=card.token;
      owner.socket.close();
      owner=await app.connect();
      expect((await ask('memoryRestore',{token})).card).toMatchObject({token,value:card.value});
      expect((await ask('memoryDecision',{token,confirm})).message).toContain(confirm?'Запомнил':'отменено');
      expect((await ask('memoryDecision',{token,confirm:true})).type).toBe('error');
    }
    owner.send({type:'send',id:1,text,clientMessageId:crypto.randomUUID()});
    expect((await owner.next(m=>m.type==='ownerMemory')).message).toContain('уже есть');
  } finally {await app.stop();}
},20000);
