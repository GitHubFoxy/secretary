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

function run(text: string, late?:()=>void, images: import('./images').Image[] = []) {
  const folder = join(root, text);
  mkdirSync(folder);
  const interrupt = new AbortController();
  const events: string[] = [];
  const timeline: string[] = [];
  let saved: Steer | undefined;
  let delivery: Promise<string> | undefined;
  const result = codexTurn({
    folder, model: 'm', reasoning: null, resumeId: null, interrupt: interrupt.signal, stop: new AbortController().signal,
    onSessionId() {}, onDispatching() {}, onAccepted: () => events.push('accepted'),
    onEvent(message) {
      if (message.method === 'turn/completed') {
        const { threadId, turn } = message.params;
        timeline.push(`${threadId}/${turn.id}/${turn.status}`);
      }
    },
    onSteer(send, supportsImages) {
      if (!send) { events.push('clear'); timeline.push('clear'); return; }
      saved = send;
      events.push('ready');
      const veto = send('veto', () => { throw new Error('veto'); });
      void veto.catch(error => events.push(error.message));
      delivery = send(text, () => events.push('dispatch'), late, supportsImages ? images : []).catch(error => {
        timeline.push(error.message);
        return 'uncertain';
      });
      events.push('returned');
      if (text === 'OLD' || text === 'STALE') void delivery.then(() => interrupt.abort());
    },
  }, text === 'FAST' || text.startsWith('EARLY') ? text : 'LONG', []);
  return { events, timeline, result, delivery: () => delivery, saved: () => saved,
    requests: () => readFileSync(join(folder, 'steer.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) };
}

for (const text of ['привет', 'LATE', 'SILENT', 'WRONG', 'ERROR', 'OLD', 'STALE', 'EOF']) {
  test(`Codex turn/steer — ${text}`, async () => {
    const t = run(text);
    const rejected = text === 'OLD' || text === 'STALE';
    expect(await t.result).toBe(!rejected && text !== 'EOF');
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

test('таймаут steer отключает канал, исходный ход завершается сам', async () => {
  const t = run('STUCK');
  expect(await t.result).toBe(true);
  expect(await t.delivery()).toBe('uncertain');
  expect(t.timeline).toEqual(['clear', expect.stringContaining('delivery_uncertain'), 'codex-thread/turn-1/completed']);
  expect(t.requests()).toHaveLength(1);
});

test('чужие turn/completed не попадают в onEvent и не завершают ход', async () => {
  const t = run('FOREIGN');
  expect(await t.result).toBe(true);
  expect(await t.delivery()).toBe('accepted');
  expect(t.timeline).toEqual(['clear', 'codex-thread/turn-1/completed']);
});

for (const status of ['completed', 'failed']) {
  test(`Codex учитывает ранний turn/completed (${status}) только своего хода до открытия steer`, async () => {
    const t = run('EARLY-' + status);
    expect(await t.result).toBe(status === 'completed');
    expect(t.events).toEqual(['accepted']);
    expect(t.timeline).toEqual(['codex-thread/turn-1/' + status]);
  });
}

test('Codex turn/steer передаёт две картинки в текущий ход', async () => {
  const t = run('фото', undefined, [{type:'image/png',data:'iVBORw0KGgo='}, {type:'image/jpeg',data:'/9j/'}]);
  expect(await t.result).toBe(true);
  expect(await t.delivery()).toBe('accepted');
  expect(t.requests()).toEqual([{threadId:'codex-thread',expectedTurnId:'turn-1',input:[
    {type:'text',text:'фото',text_elements:[]},
    {type:'image',url:'data:image/png;base64,iVBORw0KGgo='},
    {type:'image',url:'data:image/jpeg;base64,/9j/'},
  ]}]);
});

test('после таймаута и turn/completed признаётся только ACK нужного turn/steer',async()=>{
  const saved=harnessTiming.steerDeadlineMs;
  harnessTiming.steerDeadlineMs=50;
  try {
    for (const text of ['SLOW-ACK','SLOW-WRONG']) {
      let late=0;
      const t=run(text,()=>late++);
      expect(await t.result).toBe(true);
      expect(await t.delivery()).toBe('uncertain');
      expect(t.requests()).toHaveLength(1);
      expect(late).toBe(text==='SLOW-ACK'?1:0);
    }
  } finally { harnessTiming.steerDeadlineMs=saved; }
});

test('Снимок меню — без подтверждения временного треда Codex не получает запрос', async () => {
  const folder = join(root, 'frame-no-confirmation');
  mkdirSync(folder);
  let dispatched = false;
  await expect(codexTurn({
    folder, model:'m', reasoning:null, resumeId:null, ephemeralFrames:true,
    interrupt:new AbortController().signal, stop:new AbortController().signal,
    onSessionId() {}, onEvent() {}, onAccepted() {}, onDispatching() { dispatched = true; },
  }, 'Покажи меню', [])).rejects.toThrow('не подтвердил временный контекст');
  expect(dispatched).toBe(false);
  expect(await Bun.file(join(folder, 'calls.log')).exists()).toBe(false);
});
