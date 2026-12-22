import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from './database';
import { Sessions } from './sessions';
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
  writeFileSync(join(root, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${import.meta.dir}/test-fixtures/steer-command.ts"\n`, {mode:0o755});
  process.env.PATH = root + ':' + path;
  const db = openDatabase(':memory:');
  const speech: unknown[] = [];
  const sessions = new Sessions(db, {
    turns:{codex:codexTurn}, checkModel: async () => {}, onChange() {},
    onEvent(_, event) { if (event.type === 'speech_start') speech.push(event); },
  });
  const steps = async () => Bun.file(join(folder, 'steps.log')).text().catch(() => '');
  try {
    sessions.load(root);
    const settings = {harness:'codex', model:'test', reasoning:null};
    const s = await sessions.create({...settings,folder});
    const w = await sessions.create({...settings,folder:worker,parentId:s.id});
    s.send('долгая команда');
    await until(async () => (await steps()).includes('running'));
    s.sendDelegated('новое задание','follow_up');
    const key = crypto.randomUUID();
    const receipt = s.sendDelegated('уточнение','steer',key);
    w.send('проверить');
    await until(async () => (await steps()).includes('steer [report'));
    await until(() => s.deliveryStatus(receipt.queueId) === 'accepted');
    expect(s.sendDelegated('уточнение','steer',key).delivery).toBe('accepted');
    expect(await steps()).not.toContain('новое задание');
    writeFileSync(join(folder,'release'), '');
    await until(() => s.info.status === 'idle');
    expect((await steps()).trim().split('\n')).toEqual([
      'start долгая команда','running','steer уточнение',
      `steer [report #${w.id} codex ${worker}] результат`,'completed','start новое задание',
    ]);
    expect(s.queue.length).toBe(0);
    expect(speech).toEqual([]);
  } finally {
    process.env.PATH = path;
    rmSync(root, {force:true,recursive:true});
    db.close();
  }
});
