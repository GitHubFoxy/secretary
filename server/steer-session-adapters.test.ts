import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeTurn } from './claude';
import { openDatabase } from './database';
import { agyTurn, opencodeTurn } from './opencode';
import { Sessions } from './sessions';

async function until(condition: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Не дождались условия ' + condition);
    await Bun.sleep(10);
  }
}

for (const [harness, mode] of [
  ['claude', 'unsupported'], ['agy', 'unsupported'], ['opencode', 'unsupported'],
  ['opencode', 'injected'], ['opencode', 'rejected'],
] as const) {
  test(`${harness} (${mode}): уточнение опережает новое поручение без отмены и дублей`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'steer-session-'));
    const folder = join(root, 'specialist');
    mkdirSync(folder);
    const path = process.env.PATH;
    const cli = join(import.meta.dir, 'test-fixtures/steer-session-cli.ts');
    writeFileSync(join(root, harness), `#!/bin/sh\nexec "${process.execPath}" "${cli}" ${mode}\n`, { mode: 0o755 });
    const steps = () => readFileSync(join(folder, 'steps'), 'utf8').trim().split('\n');
    const db = openDatabase(':memory:');
    const sessions = new Sessions(db, {
      turns: { claude: claudeTurn, agy: agyTurn, opencode: opencodeTurn },
      checkModel: async () => {}, onChange() {}, onEvent() {},
    });
    process.env.PATH = root + ':' + path;
    try {
      sessions.load(root);
      const s = await sessions.create({ harness, folder, model: harness === 'claude' ? 'claude-test' : 'default', reasoning: null });
      try {
        s.send('долгая команда');
        await until(() => s.events().some(e => e.type === 'assistant' || e.params?.update?.sessionUpdate === 'tool_call'));
        const later = s.sendDelegated('новое поручение', 'follow_up');
        const key = crypto.randomUUID();
        const note = s.sendDelegated('уточнение', 'steer', key);
        const running = ['prompt долгая команда'];
        if (mode !== 'unsupported') {
          running.push(mode + ' уточнение');
          await until(() => steps().length === 2);
        }
        const delivery = mode === 'injected' ? 'accepted' : 'queued';
        await until(() => s.deliveryStatus(note.queueId) === delivery);
        expect(s.sendDelegated('уточнение', 'steer', key)).toMatchObject({ queueId: note.queueId, delivery });
        expect(s.deliveryStatus(later.queueId)).toBe('queued');
        expect(steps()).toEqual(running);

        writeFileSync(join(folder, 'release'), '');
        await until(() => s.info.status === 'idle');
        expect(steps()).toEqual([
          ...running, 'completed', ...(mode === 'injected' ? [] : ['prompt уточнение']), 'prompt новое поручение',
        ]);
        expect(s.deliveryStatus(note.queueId)).toBe('accepted');
        expect(s.deliveryStatus(later.queueId)).toBe('accepted');
        expect(s.queue.length).toBe(0);
        expect(s.events().filter(e => e.type === 'cancelled' || e.type === 'delivery_uncertain')).toEqual([]);
      } finally {
        if (s.info.status === 'running') {
          s.stop();
          await until(() => s.info.status !== 'running');
        }
      }
    } finally {
      process.env.PATH = path;
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
