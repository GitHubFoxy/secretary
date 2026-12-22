import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from './database';
import { Sessions } from './sessions';
import { serveMcp } from './mcp';
import { harnessTiming } from './harness';
import { codexTurn } from './codex';

async function until(condition: () => boolean | Promise<boolean>) {
  const end = Date.now() + 3000;
  while (!await condition()) {
    if (Date.now() > end) throw new Error(String(condition));
    await Bun.sleep(10);
  }
}

test('уточнение и отчёт во время команды, независимое поручение только после неё', async () => {
  const root = mkdtempSync(join(tmpdir(), 'steer-command-'));
  const folder = join(root, 'specialist'), worker = join(root, 'worker');
  mkdirSync(folder); mkdirSync(worker);
  const path = process.env.PATH;
  const deadline = harnessTiming.steerDeadlineMs;
  writeFileSync(join(root, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${import.meta.dir}/test-fixtures/steer-command.ts"\n`, {mode:0o755});
  process.env.PATH = root + ':' + path;
  const db = openDatabase(':memory:');
  const speech: unknown[] = [];
  const sessions = new Sessions(db, {
    turns:{codex:codexTurn}, checkModel: async () => {}, onChange() {},
    onEvent(_, event) { if (event.type === 'speech_start') speech.push(event); },
  });
  sessions.load(root);
  const server = serveMcp(sessions, {port:0, root, listModels:async () => []});
  async function tool(caller: number, name: string, args: object) {
    const response = await fetch(new URL('mcp/' + caller, server.url), {
      method:'POST',
      headers:{'content-type':'application/json', authorization:'Bearer ' + sessions.get(caller).context.mcpToken},
      body:JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/call', params:{name, arguments:args}}),
    });
    const {result} = await response.json();
    expect(result.isError).not.toBe(true);
    return JSON.parse(result.content[0].text);
  }
  const steps = async () => Bun.file(join(folder, 'steps.log')).text().catch(() => '');
  try {
    const settings = {harness:'codex', model:'test', reasoning:null};
    const s = await sessions.create({...settings,folder});
    const w = await sessions.create({...settings,folder:worker,parentId:s.id});
    await tool(1,'delegate',{id:s.id, task:'долгая команда'});
    await until(async () => (await steps()).includes('running'));
    const later = await tool(1,'send',{id:s.id, message:'новое задание', mode:'follow_up'});
    expect(later.delivery).toBe('queued');
    const key = crypto.randomUUID();
    const note = {id:s.id, message:'уточнение', mode:'steer', clientMessageId:key};
    const receipt = await tool(1,'send',note);
    await tool(s.id,'send',{id:w.id, message:'проверить', mode:'follow_up'});
    await until(async () => (await steps()).includes('steer [report'));
    await until(() => s.deliveryStatus(receipt.queueId) === 'accepted');
    expect(await tool(1,'send',note)).toMatchObject({queueId:receipt.queueId, delivery:'accepted'});
    expect((await tool(1,'read',{id:s.id, queueId:receipt.queueId})).delivery).toBe('accepted');
    harnessTiming.steerDeadlineMs = 250;
    const lost = {...note, message:'без квитанции', clientMessageId:crypto.randomUUID()};
    const sent = await tool(1,'send',lost);
    await until(() => s.deliveryStatus(sent.queueId) === 'uncertain');
    expect(await tool(1,'send',lost)).toMatchObject({queueId:sent.queueId, delivery:'uncertain'});
    expect(s.info.status).toBe('running');
    expect(await steps()).not.toContain('новое задание');
    writeFileSync(join(folder,'release'), '');
    await until(() => s.info.status === 'idle');
    await until(() => sessions.get(1).info.status === 'idle');
    expect(sessions.chatHistory(1, 20).filter(m => m.kind === 'report')).toHaveLength(2);
    expect((await steps()).trim().split('\n')).toEqual([
      'start долгая команда','running','steer уточнение',
      `steer [report #${w.id} codex ${worker}] результат`,'steer без квитанции','completed','start новое задание',
    ]);
    expect(s.queue.length).toBe(0);
    expect(s.events().filter(e => e.type === 'error')).toEqual([]);
    expect(s.events().filter(e => e.method === 'turn/completed')).toHaveLength(2);
    expect(speech).toEqual([]);
  } finally {
    harnessTiming.steerDeadlineMs = deadline;
    server.stop(true);
    process.env.PATH = path;
    rmSync(root, {force:true,recursive:true});
    db.close();
  }
});
