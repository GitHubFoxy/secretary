import { afterAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from './database';
import { Sessions } from './sessions';
import { codexTurn } from './codex';

const root = mkdtempSync(join(tmpdir(), 'quick-codex-'));
const bin = join(root, 'bin');
mkdirSync(bin);
writeFileSync(join(bin, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, 'test-fixtures', 'fake-codex.ts')}" "$@"\n`);
chmodSync(join(bin, 'codex'), 0o755);
const oldPath = process.env.PATH;
process.env.PATH = `${bin}:${oldPath}`;
afterAll(() => { process.env.PATH = oldPath; rmSync(root, { recursive: true, force: true }); });

const until = async (check: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timeout');
    await Bun.sleep(5);
  }
};

test('Codex завершился до открытия steer: уточнение не теряется и идёт тем же тредом', async () => {
  const folder = join(root, 'fast');
  mkdirSync(folder);
  const db = openDatabase(':memory:');
  db.run("INSERT INTO sessions (id,parent_id,harness,model,folder,status) VALUES (1,NULL,'codex','test',?,'idle')", [folder]);
  const events: any[] = [];
  const sessions = new Sessions(db, {
    turns: { codex: codexTurn }, checkModel: async () => {}, onChange() {},
    onEvent: (_, event) => { events.push(event); },
  });
  sessions.load(folder);
  const session = sessions.get(1);
  const key = crypto.randomUUID();
  session.send('FAST');
  session.send('уточнение', [], { inputFiles: [], clientMessageId: key, ownerInput: { steer: true } });
  await until(() => session.events().filter(e => e.type === 'user').length === 2);
  await until(() => session.info.status === 'idle' && session.queue.length === 0);
  expect(session.events().filter(e => ['cancelled', 'delivery_uncertain'].includes(e.type))).toEqual([]);
  expect(session.events().filter(e => e.type === 'user').map(e => e.message.content)).toEqual(['FAST', 'уточнение']);
  const calls = readFileSync(join(folder, 'calls.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(calls.map(c => c.text)).toEqual(['FAST', 'уточнение']);
  expect(calls[0].text).toBe('FAST');
  const rpc = readFileSync(join(folder, 'rpc.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(rpc).toEqual([
    { method: 'thread/start', threadId: null },
    { method: 'thread/resume', threadId: 'codex-thread' },
  ]);
  expect(existsSync(join(folder, 'steer.log'))).toBe(false);
  expect(session.info.harness_session_id).toBe('codex-thread');
  expect(events.some(e => e.type === 'error')).toBe(false);
  db.close();
});

for (const scenario of ['Secretary','Specialist','delegated']) {
  test('Codex после занятого канала принимает 4 Owner, 2 поручения и 7 отчётов по порядку — '+scenario, async () => {
    const folder = join(root,scenario);
    mkdirSync(folder);
    writeFileSync(join(folder,'priority.fixture'),'');
    const db = openDatabase(':memory:');
    const main = scenario === 'Secretary';
    const delegated = scenario === 'delegated';
    const reports:string[] = [];
    const sessions = new Sessions(db, {
      turns: {codex:codexTurn, claude:async (options,text) => {
        reports.push(text);
        options.onDispatching();
        options.onAccepted();
        options.onEvent({type:'result',result:'NO_REPLY'});
        return true;
      }},
      checkModel: async () => {}, onChange() {}, onEvent() {},
    });
    db.run("INSERT INTO sessions (id,parent_id,harness,model,folder,status) VALUES (1,NULL,?,'test',?,'idle')",
      [main ? 'codex' : 'claude',folder]);
    sessions.load(folder);
    const s = main ? sessions.get(1) : await sessions.create({folder,harness:'codex',model:'test',reasoning:null});
    const log = join(folder,'input.log');
    const wire = () => existsSync(log) ? readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line)) : [];
    const photo = {type:'image/png',data:'iVBORw0KGgo='};
    const keys = Array.from({length:4},()=>crypto.randomUUID());
    const owner = (i:number) => s.send('O'+i, i===2?[photo]:[], { inputFiles: [], clientMessageId: keys[i-1], ownerInput: {steer:true} });
    const task = (i:number) => s.sendDelegated('M'+i,'steer',crypto.randomUUID(),!main);
    try {
      if (delegated) sessions.sendToSpecialist(s.id,'LONG',{delegated:true});
      else s.send('LONG', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
      const gate = scenario === 'Specialist'
        ? s.send('gate', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} })!
        : s.enqueueReport('gate').id;
      await until(()=>wire().length===2);
      s.enqueueReport('R1');
      task(1);
      owner(1); owner(2);
      s.enqueueReport('R2');
      task(2);
      owner(3); owner(4);
      for (let i=3;i<=7;i++) s.enqueueReport('R'+i);
      // The client lost its reply and repeats the identical photo command.
      owner(2);
      writeFileSync(join(folder,'release'),'');
      await until(()=>s.deliveryStatus(gate)==='accepted');
      if (delegated) {
        await until(()=>s.queue.length===4);
        expect(keys.map(key=>s.clientReceipt(key).delivery)).toEqual(Array(4).fill('queued'));
        expect(wire().slice(2).map(row=>row.method)).toEqual(['turn/steer','turn/steer','turn/steer']);
      }
      else await until(()=>s.clientReceipt(keys[3]).delivery==='accepted');
      if (main) await until(()=>s.queue.length===0);
      writeFileSync(join(folder,'finish'),'');
      await until(()=>s.info.status==='idle' && !s.queue.length && sessions.get(1).info.status==='idle',20000);
      const inputs = wire();
      const owners=['O1','O2','O3','O4'];
      const updates=['M1','M2','R1','R2','R3','R4','R5','R6','R7'];
      expect(inputs.flatMap(row=>row.input[0].text.split('\n\n'))).toEqual([
        'LONG','gate',...(delegated ? [...updates,...owners] : [...owners,...updates]),
      ]);
      const picture = inputs.find(row=>row.input[0].text==='O2');
      expect(picture.input[1]).toEqual({type:'image',url:'data:image/png;base64,iVBORw0KGgo='});
      expect(picture.method).toBe(delegated ? 'turn/start' : 'turn/steer');
      expect(reports.map(text=>text.split('] ').at(-1))).toEqual(main ? [] :
        delegated ? ['ANSWER LONG'] : ['ANSWER M1','ANSWER M2']);
      expect(s.events().filter(e=>e.type==='user' && keys.includes(e.clientMessageId))).toHaveLength(4);
    } finally {
      writeFileSync(join(folder,'release'),'');
      writeFileSync(join(folder,'finish'),'');
      if (s.info.status==='running') s.stop();
      await until(()=>s.info.status!=='running');
      db.close();
    }
  },30000);
}

test('обрыв Codex до ACK фото не повторяет его и не отдаёт место следующей реплики отчёту', async () => {
  const folder = join(root,'lost-ack');
  mkdirSync(folder);
  const db = openDatabase(':memory:');
  db.run("INSERT INTO sessions (id,parent_id,harness,model,folder,status) VALUES (1,NULL,'codex','test',?,'idle')", [folder]);
  const sessions = new Sessions(db, {
    turns:{codex:codexTurn}, checkModel:async()=>{}, onChange(){}, onEvent(){},
  });
  sessions.load(folder);
  const s = sessions.get(1);
  const key = crypto.randomUUID();
  const photo = () => s.send('EOF', [{type:'image/png',data:'iVBORw0KGgo='}], { inputFiles: [], clientMessageId: key, ownerInput: {} });
  s.send('LONG');
  s.enqueueReport('R1');
  s.sendDelegated('M1','steer');
  photo();
  s.send('O2', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  await until(()=>s.info.status==='idle' && !s.queue.length,15000);
  expect(s.clientReceipt(key).delivery).toBe('uncertain');
  photo();
  const rows = (name:string) => readFileSync(join(folder,name),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  expect(rows('steer.log').map(row=>row.input[0].text)).toEqual(['EOF']);
  expect(rows('calls.log').map(row=>row.text)).toEqual(['LONG','O2','M1','R1']);
  expect(s.queue.length).toBe(0);
  db.close();
},20000);

test('четыре личных ответа Specialist остаются у владельца, Secretary получает только отчёт задания', async()=>{
  const folder=join(root,'private');
  mkdirSync(folder);
  const db=openDatabase(':memory:');
  const reports:string[]=[];
  const sessions=new Sessions(db,{
    turns:{codex:codexTurn,claude:async(options,text)=>{
      reports.push(text.split('] ').at(-1)!);
      options.onDispatching();
      options.onAccepted();
      options.onEvent({type:'result',result:'NO_REPLY'});
      return true;
    }},
    checkModel:async()=>{},onChange(){},onEvent(){},
  });
  db.run("INSERT INTO sessions (id,parent_id,harness,model,folder,status) VALUES (1,NULL,'claude','test',?,'idle')",[folder]);
  sessions.load(folder);
  const s=await sessions.create({folder,parentId:1,harness:'codex',model:'test',reasoning:null});
  const markers=['PRIVATE-1','PRIVATE-2','PRIVATE-3','PRIVATE-4'];
  const idle=()=>s.info.status==='idle' && !s.queue.length && sessions.get(1).info.status==='idle';
  for (const text of markers) {
    s.send(text, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
    await until(idle);
  }
  sessions.sendToSpecialist(s.id,'TASK-ONLY',{delegated:true});
  await until(idle);
  const inputs=readFileSync(join(folder,'calls.log'),'utf8').trim().split('\n').map(line=>JSON.parse(line).text);
  const answers=sessions.chatHistory(s.id,30).map(m=>m.text).filter(text=>text?.startsWith('ANSWER '));
  expect(inputs).toEqual([...markers,'TASK-ONLY']);
  expect(answers).toEqual(inputs.map(text=>'ANSWER '+text));
  expect(reports).toEqual(['ANSWER TASK-ONLY']);
  const rpc=readFileSync(join(folder,'rpc.log'),'utf8').trim().split('\n').map(line=>JSON.parse(line).method);
  expect(rpc).toEqual(['thread/start','thread/resume','thread/resume','thread/resume','thread/start']);
  db.close();
},20000);
