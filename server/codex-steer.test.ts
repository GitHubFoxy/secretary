import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexTurn } from './codex';
import { harnessTiming, type Steer } from './harness';

const root = mkdtempSync(join(tmpdir(), 'codex-steer-'));
const path = process.env.PATH;
writeFileSync(join(root, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${import.meta.dir}/test-fixtures/fake-codex.ts" "$@"\n`, { mode: 0o755 });
process.env.PATH = `${root}:${path}`;
const deadline = harnessTiming.steerDeadlineMs;
harnessTiming.steerDeadlineMs = 500;
afterAll(() => {
  process.env.PATH = path;
  harnessTiming.steerDeadlineMs = deadline;
  rmSync(root, { recursive: true, force: true });
});

function run(text: string) {
  const folder = join(root, text);
  mkdirSync(folder);
  const interrupt = new AbortController();
  const events: string[] = [];
  let saved: Steer | undefined;
  let delivery: Promise<string> | undefined;
  const result = codexTurn({
    folder, model: 'm', reasoning: null, resumeId: null, interrupt: interrupt.signal, stop: new AbortController().signal,
    onSessionId() {}, onEvent() {}, onDispatching() {}, onAccepted: () => events.push('accepted'),
    onSteer(send) {
      if (!send) { events.push('clear'); return; }
      saved = send;
      events.push('ready');
      const veto = send('veto', () => { throw new Error('veto'); });
      void veto.catch(error => events.push(error.message));
      delivery = send(text, () => events.push('dispatch')).catch(() => 'uncertain');
      events.push('returned');
      if (text === 'OLD' || text === 'STALE') void delivery.then(() => interrupt.abort());
    },
  }, text === 'FAST' ? text : 'LONG', []);
  return { events, result, delivery: () => delivery, saved: () => saved,
    requests: () => readFileSync(join(folder, 'steer.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) };
}

for (const text of ['привет', 'LATE', 'SILENT', 'WRONG', 'ERROR', 'OLD', 'STALE', 'EOF', 'STUCK']) {
  test(`Codex turn/steer — ${text}`, async () => {
    const t = run(text);
    const rejected = text === 'OLD' || text === 'STALE';
    expect(await t.result).toBe(!rejected && text !== 'EOF' && text !== 'STUCK');
    expect(await t.delivery()).toBe(rejected ? 'rejected' : ['привет', 'LATE'].includes(text) ? 'accepted' : 'uncertain');
    expect(t.events).toEqual(['accepted', 'ready', 'dispatch', 'returned', 'veto', 'clear']);
    expect(await t.saved()!('late', () => { throw new Error('closed'); })).toBe('rejected');
    expect(t.requests()).toEqual([{ threadId: 'codex-thread', expectedTurnId: 'turn-1', input: [{ type: 'text', text, text_elements: [] }] }]);
  });
}

test('Codex не публикует steer после завершения в том же блоке, что и ответ turn/start', async () => {
  const t = run('FAST');
  expect(await t.result).toBe(true);
  expect(t.events).toEqual(['accepted']);
});
