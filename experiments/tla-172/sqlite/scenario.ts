import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { openDatabase } from './database';
import type { Turn } from './harness';
import { Sessions } from './sessions';

async function check() {
  const dir = mkdtempSync(process.env.TMPDIR + '/restart-');
  let attempts = 0, manual = false;
  const turn: Turn = async (o, text) => {
    if (text === 'задача') {
      attempts++;
      if (!manual) throw new Error('spawn failed');
    }
    o.onDispatching();
    o.onAccepted();
    return true;
  };
  function boot() {
    const db = openDatabase(dir + '/db.sqlite');
    const sessions = new Sessions(db, {
      turns: { claude: turn, codex: turn, agy: turn, opencode: turn },
      async checkModel() {}, onEvent() {}, onChange() {},
    });
    sessions.load(dir);
    return { db, sessions };
  }
  let host = boot();
  try {
    const child = await host.sessions.create({ parentId: 1, folder: dir, harness: 'claude', model: 'm', reasoning: null });
    child.send('задача');
    const id = child.queue.list()[0].id;
    const rows = [];
    for (let step = 0; step < 4; step++) {
      if (step === 1 || step === 2) {
        host.db.close();
        host = boot();
        host.sessions.resumePending();
      }
      const s = host.sessions.get(child.id);
      if (step === 3) {
        manual = true;
        s.sendQueued(id);
      }
      await new Promise<void>(resolve => setImmediate(resolve));
      const queue = s.queue.list().map(m => [m.id, m.text]);
      const accepted = s.events().filter(e => e.type === 'user').length;
      const reports = host.sessions.get(1).events().filter(e =>
        e.type === 'user' && (e.text ?? e.message.content).startsWith(`[report #${child.id} `)
      ).length;
      rows.push([attempts, reports, queue, accepted]);
    }
    const mode = process.argv[2];
    const legacy = mode === 'legacy';
    const failed = (count: number) => [count, count, [[id, 'задача']], 0];
    console.log(mode, rows.map(([a, r]) => a + '/' + r).join(' → '));
    const expected = legacy ? [1, 2, 3] : [1, 1, 1];
    const last = expected[2];
    assert.deepEqual(rows, [...expected.map(failed), [last + 1, last, [], 1]]);
  } finally {
    host.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
await check();
