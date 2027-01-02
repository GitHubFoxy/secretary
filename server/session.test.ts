import { archiveEvents } from './archive-events';
import {prepareFolder} from './new-folder';
import {existsSync,symlinkSync} from 'node:fs';
import { createDispatcher, dispatcherFor } from './mcp-dispatcher';
import { AndroidActions } from './android';
import { publishUnread, replies, replyHello, unreadCounts } from './replies';
import { CALL_PROMPT } from './persona';
import { VoiceCalls } from './calls';
import { Nodes } from './nodes';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { openDatabase, recall, writeEvent } from './database';
import { draftState, getDraft, saveDraft } from './drafts';
import { listNotes, saveNote, deleteNote } from './notes';
import { harnessTiming, type Turn, type TurnOptions } from './harness';
import { NodeImagesRejected, type Session } from './session';
import { ReportRoute } from './queue';
import { VoiceContext } from './voice-context';
import { reportText, chatMessage, chatPage, chatTranscript } from './chat';
import { Sessions } from './sessions';

type Call = { images: Parameters<Turn>[2]; startedAt: number; text: string; options: TurnOptions; start(): void; answer(text: string): void; end(completed: boolean): void; fail(error?: Error): void };

function setup(db: Database = openDatabase(':memory:'), folder = '/home/u/.secretary', nodes?: (turn: Turn) => ConstructorParameters<typeof Sessions>[1]["nodes"], publish?: (event: any) => void, prepareLocalFolder?:typeof prepareFolder) {
  const calls: Call[] = [];
  const published: any[] = [];
  // Like a real harness, a started turn reports its session id, so the next turn resumes it.
  const turn: Turn = (options, text, images) => new Promise((resolve, reject) => calls.push({
    images,
    text, options, startedAt: Date.now(),
    start() { options.onSessionId(options.resumeId ?? `thread-${calls.length}`); options.onDispatching(); options.onAccepted(); },
    answer(answer) { options.onEvent({ type: 'result', result: answer }); resolve(true); },
    end: resolve,
    fail: (error?: Error) => reject(error ?? new Error('spawn failed')),
  }));
  const sessions = new Sessions(db, {
    prepareLocalFolder, nodes: nodes?.(turn),
    turns: { claude: turn, codex: turn, opencode: turn, agy: turn },
    checkModel: async (_, model) => { if (model === 'bad') throw new Error('Unsupported model'); },
    publish,
    onEvent: (_, event) => { published.push(event); return publish?.(event); },
    onChange() {},
  });
  sessions.load(folder);
  const create = (extra = {}) => sessions.create({ harness: 'claude', model: 'm', reasoning: null, folder: '/tmp', ...extra });
  return { db, calls, published, sessions, create, turn };
}
const tick = () => Bun.sleep(0);
const history = (s: Session) => s.events().filter(e => ['user', 'cancelled', 'delivery_uncertain'].includes(e.type)).map(e => `${e.type} ${e.text ?? e.message.content}`);
const statuses = (s: Session) => s.events().filter(e => e.type === 'status').map(e => e.status);
const pending = (db: Database) => (db.query('SELECT COUNT(*) AS n FROM pending_messages').get() as { n: number }).n;

test('отказ записи active_turns оставляет сообщение в очереди без публикации', () => {
  const { db, sessions, calls, published } = setup();
  const session = sessions.get(1);
  session.send('задача');
  const { onDispatching, onAccepted } = calls[0].options;
  onDispatching();
  const queued = session.queue.list();
  published.length = 0;
  db.exec("CREATE TRIGGER broken BEFORE INSERT ON active_turns BEGIN SELECT RAISE(FAIL,'disk'); END");

  expect(() => onAccepted()).toThrow('disk');
  expect(history(session)).toEqual([]);
  expect(db.query('SELECT in_flight FROM pending_messages').all()).toEqual([{ in_flight: 1 }]);
  expect(session.queue.list()).toEqual(queued);
  expect(published).toEqual([]);

  db.exec('DROP TRIGGER broken');
  onAccepted();
  expect(db.query('SELECT session_id FROM active_turns').all()).toEqual([{ session_id: session.id }]);
  expect(pending(db)).toBe(0);
  expect(session.queue.list()).toEqual([]);
  expect(history(session)).toEqual(['user задача']);
  expect(published.map(event => event.type)).toEqual(['user', 'queue']);
});

test('событие ответа публикуется только после успешного завершения Secretary Agent', async () => {
  const { db, sessions, calls, published, create } = setup();
  const secretary = sessions.get(1);
  secretary.send('привет'); calls[0].start();
  calls[0].options.onEvent({type:'result', result:'# Ответ\n- **Ссылка**: [сайт](https://example.org)\n- `команда`'});
  expect(published.filter(e => e.type === 'secretary_reply')).toEqual([]);
  calls[0].end(true); await tick();
  expect(published.filter(e => e.type === 'secretary_reply')).toEqual([{type:'secretary_reply', confirmed:true, cursor:chatPage(db, 1).messages.at(-1)!.cursor, text:'Ответ\n• Ссылка: сайт\n• команда'}]);
  const specialist = await create();
  specialist.send('задача'); calls[1].start(); calls[1].answer('готово'); await tick();
  secretary.send('ещё'); calls[2].start(); calls[2].options.onEvent({type:'result', result:'черновик'}); calls[2].end(false); await tick();
  expect(published.filter(e => e.type === 'secretary_reply')).toHaveLength(1);
});

for (const completed of [true, false]) {
  test(`срочное сообщение после result: ${completed ? 'готовый ответ приходит один раз' : 'черновик не приходит'}`, async () => {
    const { db, sessions, calls, published } = setup();
    const secretary = sessions.get(1);
    secretary.send('вопрос');
    calls[0].start();
    calls[0].options.onEvent({ type: 'result', result: 'первый' });
    const first = chatPage(db, 1).messages.at(-1)!.cursor;
    secretary.send('срочно', undefined, { immediate: true });
    expect(calls[0].options.interrupt.aborted).toBe(true);
    calls[0].end(completed);
    await tick();

    expect(calls[1].text).toBe('срочно');
    calls[1].start();
    calls[1].answer('второй');
    await tick();
    const second = chatPage(db, 1).messages.at(-1)!.cursor;
    const expected = [{ confirmed:true, cursor: second, text: 'второй' }];
    if (completed) expected.unshift({ confirmed:true, cursor: first, text: 'первый' });
    expect(replies(db, 0).items).toEqual(expected);
    expect(published.filter(e => e.type === 'secretary_reply')).toEqual(
      expected.map(reply => ({ type: 'secretary_reply', ...reply })),
    );
  });
}

test('sendQueued не делает старый отчёт последним ни до, ни после его доставки', async () => {
  const {db, calls, sessions, create} = setup();
  const secretary = sessions.get(1);
  const voice = new VoiceContext(db);
  const child = await create({parentId:1});
  secretary.send('ход');
  calls[0].start();
  for (const answer of ['A', 'B']) {
    child.send('задача');
    const call = calls.at(-1)!;
    call.start();
    call.answer(answer);
    await tick();
  }
  const [,b] = secretary.queue.list();
  secretary.sendQueued(b.id);
  expect(calls[0].options.interrupt.aborted).toBeFalse();
  calls[0].answer('готово');
  await tick();
  calls[3].fail(new Error('SESSION_WORKTREE_MISSING'));
  await tick();
  secretary.sendQueued(b.id);
  calls[4].start();
  expect(secretary.queue.list()).toMatchObject([{text:reportText(child.info, 'A'), reportText:'A'}]);
  expect(voice.publicReport(secretary.queue.list())).toBe(`Отчёт #${child.id}: B`);
  calls[4].answer('ok');
  await tick();
  expect(calls[5].text).toContain(reportText(child.info, 'A'));
  calls[5].start();
  expect(voice.latestReport()).toBe(`Отчёт #${child.id}: B`);
  calls[5].answer('ok');
  await tick();
});

test('выбранное сообщение из очереди прерывает ход, остальные сохраняют порядок', async () => {
  const { db, calls, create } = setup();
  const s = await create();
  s.send('ход'); calls[0].start();
  s.send('первое'); s.send('выбранное'); s.send('последнее');
  const id = s.queue.list()[1].id;
  s.sendQueued(id);
  expect(calls[0].options.interrupt.aborted).toBe(true);
  expect(s.queue.list().map(m => m.text)).toEqual(['выбранное', 'первое', 'последнее']);
  expect((db.query('SELECT urgent FROM pending_messages WHERE id = ?').get(id) as { urgent: number }).urgent).toBe(1);
  calls[0].end(false); await tick();
  expect(calls[1].text).toBe('выбранное');
  calls[1].start(); calls[1].answer('ok'); await tick();
  expect(calls[2].text).toBe('первое');
  calls[2].start(); calls[2].answer('ok'); await tick();
  expect(calls[3].text).toBe('последнее');
  expect(() => s.sendQueued(id)).toThrow();
});

test('сообщение активного хода нельзя отправить повторно из очереди', async () => {
  const { calls, create } = setup();
  const s = await create();
  s.send('ход');
  const id = s.queue.list()[0].id;
  calls[0].options.onDispatching();
  expect(() => s.sendQueued(id)).toThrow();
  expect(calls[0].options.interrupt.aborted).toBe(false);
});

test('Immediate message прерывает ход и идёт раньше обычных, срочные уходят одним ходом', async () => {
  const { db, calls, create } = setup();
  const s = await create();
  s.send('долгий');
  calls[0].start();
  s.send('обычное');
  s.send('срочно 1', undefined, { immediate: true });
  s.send('срочно 2', undefined, { immediate: true });
  expect(calls[0].options.interrupt.aborted).toBe(true);
  calls[0].end(false); await tick();
  expect(calls[1].text).toBe('срочно 1\n\nсрочно 2');
  calls[1].start(); calls[1].answer('ok'); await tick();
  calls[2].start(); calls[2].answer('ok'); await tick();
  expect(history(s)).toEqual(['user долгий', 'user срочно 1', 'user срочно 2', 'user обычное']);
  expect(statuses(s)).toEqual(['running', 'idle', 'running', 'idle']);
  expect(pending(db)).toBe(0);
});

test('Immediate message до отправки не теряет прерванное сообщение', async () => {
  const { calls, create } = setup();
  const s = await create();
  s.send('первое');
  s.send('срочно', undefined, { immediate: true });
  calls[0].end(false); await tick();
  expect(calls[1].text).toBe('срочно');
  calls[1].start(); calls[1].answer('ok'); await tick();
  expect(calls[2].text).toBe('первое');
});

test('прерывание: до отправки — отмена, после отправки без приёма — неизвестно, после приёма — в истории', async () => {
  const { calls, published, create } = setup();
  const s = await create();
  expect(s.interrupt('idle')).toBe(false);
  s.send('a');
  expect(s.interrupt('r1')).toBe(true);
  expect(s.interrupt('r2')).toBe(false);
  calls[0].end(false); await tick();
  s.send('b');
  calls[1].options.onDispatching();
  s.interrupt();
  calls[1].end(false); await tick();
  s.send('c');
  calls[2].start();
  s.send('d');
  s.interrupt('r3');
  calls[2].answer('успел'); await tick();
  expect(calls[3].text).toBe('d');
  expect(history(s)).toEqual(['cancelled a', 'delivery_uncertain b', 'user c']);
  expect(published.filter(e => e.type === 'interrupt_result')).toEqual([
    { type: 'interrupt_result', requestId: 'r1', outcome: 'ended' },
    { type: 'interrupt_result', requestId: 'r3', outcome: 'completed' },
  ]);
});

test('остановка отменяет очередь и в базе, ход убивается', async () => {
  const { db, calls, create } = setup();
  const s = await create();
  s.send('a'); calls[0].start();
  s.send('b');
  s.stop();
  expect(calls[0].options.stop.aborted).toBe(true);
  calls[0].end(false); await tick();
  expect(history(s)).toEqual(['user a', 'cancelled b']);
  expect(s.info.status).toBe('stopped');
  expect(pending(db)).toBe(0);
});

test('сообщение, отправленное во время завершения остановленного хода, уходит после него', async () => {
  const { calls, create } = setup();
  const s = await create();
  s.send('a');
  s.stop();
  s.send('b');
  calls[0].end(false); await tick();
  expect(calls.map(c => c.text)).toEqual(['a', 'b']);
});

test('сбой запуска оставляет сообщение в очереди, сбой после отправки не останавливает очередь', async () => {
  const { calls, create } = setup();
  const s = await create();
  s.send('a');
  calls[0].fail(); await tick();
  expect(s.info.status).toBe('interrupted');
  expect(s.queue.list().map(m => m.text)).toEqual(['a']);
  expect(s.events().some(e => e.type === 'error')).toBe(true);
  s.resumePending();
  calls[1].start(); calls[1].end(false); await tick();
  s.send('b');
  calls[2].options.onDispatching();
  s.send('c');
  calls[2].end(false); await tick();
  calls[3].start(); calls[3].answer('ok'); await tick();
  expect(history(s)).toEqual(['user a', 'delivery_uncertain b', 'user c']);
});

for (const restart of [false, true]) {
  test(`сводка за вчера опирается на приём до полуночи ${restart ? 'после перезапуска' : 'в живой очереди'}`, async () => {
    const before = setup();
    const skills = before.sessions.facts.skills;
    skills.decide('enable', 0, 0);
    const title = 'Сводка выполненных за вчера';
    const row = (id: string, day: number) =>
      `${id} | готово | 2026-05-01T00:00Z | ${new Date(2026, 4, day, 12).toISOString()}`;
    const correction = 'Считай только готовые по дате завершения, без даты отдельно, по номеру, сверь номера и количество';
    let cursor = 0;
    for (const id of ['A', 'B']) {
      const task = skills.begin({requestId:crypto.randomUUID(), text:title + '\n' + row(id, 10)})!;
      skills.finish(task, 'Ответ', ++cursor);
      const change = skills.begin({requestId:crypto.randomUUID(), text:correction})!;
      change.proposal!.submit({auto: {
        v:1, basis:'completed_at', state:'done_only', order:'by_id', missing:'separate', check:'count_and_ids',
      }});
      skills.finish(change, 'Принято', ++cursor);
    }
    skills.decide('approve', 1, 2);
    const clock = spyOn(Date, 'now').mockReturnValue(new Date(2026, 4, 12, 23, 59).getTime());
    try {
      const session = before.sessions.get(1);
      session.send('занято');
      before.calls[0].options.onDispatching();
      session.send([title, row('C', 11), row('D', 12)].join('\n'), [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: true });
      expect(before.calls).toHaveLength(1);
      clock.mockReturnValue(new Date(2026, 4, 13, 0, 1).getTime());
      const after = restart ? setup(before.db) : before;
      const prompts: string[] = [];
      after.turn.isolatedSummary = async options => {
        options.onDispatching();
        options.onAccepted();
        prompts.push(options.systemPrompt);
        return 'готово';
      };
      if (restart) after.sessions.resumePending();
      else {
        before.calls[0].options.onAccepted();
        before.calls[0].answer('готово');
      }
      await tick();
      expect(prompts).toHaveLength(1);
      const midnight = (day:number) => new Date(2026, 4, day).toISOString();
      expect(prompts[0]).toContain(`Период [${midnight(11)}, ${midnight(12)}).`);
      expect(prompts[0]).not.toContain('Контроль Host');
    } finally {
      clock.mockRestore();
      before.db.close();
    }
  });
}

test('очередь переживает перезапуск, отправленное до падения не повторяется', async () => {
  const before = setup();
  const s = await before.create();
  s.send('a'); before.calls[0].options.onDispatching();
  s.send('b');
  const after = setup(before.db);
  const restored = after.sessions.get(s.id);
  expect(restored.info.status).toBe('interrupted');
  expect(history(restored)).toEqual(['delivery_uncertain a']);
  after.sessions.resumePending();
  expect(after.calls.map(c => c.text)).toEqual(['b']);
});

test('отчёт Specialist доходит до родителя, даже если родителя удалили — без ошибок', async () => {
  const { calls, sessions, create } = setup();
  const parent = await create();
  const child = await create({ parentId: parent.id, name: 'Специалист' });
  child.send('задача'); calls[0].start(); calls[0].answer('готово'); await tick();
  expect(calls[1].text).toBe(`[report #${child.id} claude /tmp] готово`);
  calls[1].start(); calls[1].answer('NO_REPLY'); await tick();
  child.send('ещё'); calls[2].start();
  sessions.delete(parent.id);
  calls[2].answer('готово'); await tick();
  expect(calls).toHaveLength(3);
  expect(child.info.parent_id).toBeNull();
});

test('правила сессий: Secretary Agent, видимость, имя, настройки', async () => {
  const { calls, sessions, create } = setup();
  const secretary = sessions.get(1);
  expect(sessions.list()[0]).toMatchObject({ id: 1, secretary: true, internal: true });
  secretary.send('привет');
  expect(calls[0].options.systemPrompt).toContain('Говори как живой человек');
  calls[0].start(); calls[0].answer('ok'); await tick();
  calls.length = 0;
  expect(() => sessions.delete(1)).toThrow();
  expect(() => secretary.setHidden(true)).toThrow();
  expect(() => secretary.setName('   ')).toThrow();
  await expect(create({ folder: '/home/u/.secretary/x' }).then(s => s.setHidden(true))).rejects.toThrow();
  await expect(create({ model: 'bad', reasoning: 'high' })).rejects.toThrow('Unsupported model');
  await expect(create({ harness: 'nope' })).rejects.toThrow();

  const s = await create({ harness: 'codex' });
  s.setHidden(true);
  expect(s.info.hidden).toBe(1);
  s.send('a'); calls[0].options.onSessionId('thread-1');
  await expect(sessions.configure(s.id, { harness: 'claude', model: 'm', reasoning: null })).rejects.toThrow();
  calls[0].start(); calls[0].answer('ok'); await tick();
  await sessions.configure(s.id, { harness: 'claude', model: 'sonnet', reasoning: null });
  expect(s.info).toMatchObject({ harness: 'claude', model: 'sonnet', harness_session_id: null });
});

test('NO_REPLY у Specialist не отправляет отчёт родителю, а stop каскадно останавливает детей', async () => {
  const { calls, sessions, create } = setup();
  const specialist = await create({ parentId: 1, name: 'Проект' });
  const child = await create({ parentId: specialist.id, name: 'Фича' });

  specialist.send('проверь');
  expect(calls[0].options.systemPrompt).toContain('Ты — Specialist');
  expect(calls[0].options.mcpUrl).toMatch(/\/mcp\/2$/);
  calls[0].start(); calls[0].answer('NO_REPLY'); await tick();
  expect(calls).toHaveLength(1);

  const workerPrompt = child.context.systemPrompt;
  expect(child.context.systemPrompt).toContain('Никогда не отправляй владельцу CSV');
  expect(child.context.systemPrompt).not.toContain('preview_html');
  expect(child.context.mcpUrl).toBeUndefined();
  child.send('задача');
  expect(calls[1].options.mcpUrl).toContain('/mcp/' + child.id);
  expect(calls[1].options.systemPrompt).toBe(workerPrompt);
  calls[1].start();

  sessions.stop(specialist.id);
  expect(calls[1].options.stop.aborted).toBe(true);
});


test('сообщение голосового режима хранит получателя до начала хода, но не после перезапуска', async () => {
  const before = setup();
  const s = before.sessions.get(1);
  s.send('первое'); before.calls[0].start();
  const target = () => {};
  const otherTarget = () => {};
  s.send('голосовое', undefined, { voice: true, speechTarget: target });
  s.send('ещё голосовое', undefined, { voice: true, speechTarget: otherTarget });
  expect(before.published.some(event => event.type === 'speech_start')).toBe(false);
  before.calls[0].end(true); await tick();
  expect(before.published.find(event => event.type === 'speech_start').speechTarget).toBe(target);
  before.calls[1].start();
  before.calls[1].options.onEvent({type:'assistant', message:{content:[{type:'text', text:'Привет'}]}});
  expect(before.published.some(event => event.type === 'speech_event')).toBe(true);
  before.calls[1].end(true); await tick();
  expect(before.published.some(event => event.type === 'speech_end' && !event.interrupted)).toBe(true);
  expect(before.published.filter(event => event.type === 'speech_start').map(event => event.speechTarget)).toEqual([target, otherTarget]);
  before.calls[2].start(); before.calls[2].end(true); await tick();
  const pending = setup();
  pending.sessions.get(1).send('первое'); pending.calls[0].start();
  pending.sessions.get(1).send('голосовое', undefined, { voice: true, speechTarget: target });
  const after = setup(pending.db);
  expect(after.sessions.get(1).queue.list()[0].voice).toBe(true);
  after.sessions.resumePending();
  expect(after.published.some(event => event.type === 'speech_start')).toBe(false);
  after.calls[0].start();
  after.calls[0].options.onEvent({type:'assistant', message:{content:[{type:'text', text:'Привет'}]}});
  expect(after.published.some(event => event.type === 'speech_event')).toBe(false);
  after.calls[0].end(true); await tick();
  expect(after.published.some(event => event.type === 'speech_end')).toBe(false);
});

test('смена harness продолжает чат: событие в истории, новый harness получает переписку, смена модели — нет', async () => {
  const { calls, sessions, create } = setup();
  const s = await create();
  s.send('первый вопрос'); calls[0].start();
  calls[0].options.onEvent({ type: 'tool_use', name: 'Bash' });
  calls[0].answer('первый ответ'); await tick();

  await sessions.configure(s.id, { harness: 'claude', model: 'sonnet', reasoning: null });
  s.send('второй'); calls[1].start(); calls[1].answer('ok'); await tick();
  expect(calls[1].options.resumeId).toBe('thread-1');
  expect(calls[1].text).toBe('второй');
  expect(calls[1].options.systemPrompt).toContain('Ты — Specialist');

  await sessions.configure(s.id, { harness: 'codex', model: 'gpt', reasoning: 'high' });
  await sessions.configure(s.id, { harness: 'codex', model: 'gpt', reasoning: 'high' });
  expect(s.events().filter(e => e.type === 'model_switch').map(e => `${e.from.model}→${e.to.model}`)).toEqual(['m→sonnet', 'sonnet→gpt']);
  s.send('третий');
  expect(calls[2].options.resumeId).toBeNull();
  expect(calls[2].options.systemPrompt).toContain('Ты — Specialist');
  expect(calls[2].text).toContain('Пользователь: первый вопрос\n\nАгент: первый ответ\n\nПользователь: второй\n\nАгент: ok');
  expect(calls[2].text).not.toContain('Bash');
  expect(calls[2].text.endsWith('</history>\n\nтретий')).toBe(true);
  calls[2].start(); calls[2].answer('ok'); await tick();
  await sessions.configure(s.id, { harness: 'claude', model: 'sonnet', reasoning: null });
  s.send('четвёртый');
  expect(calls[3].options.resumeId).toBeNull();
  expect(calls[3].options.systemPrompt).toContain('Ты — Specialist');
  expect(calls[3].text).toContain('первый вопрос');
});


test('заметки сохраняются, обновляются и удаляются вместе с Session', async () => {
  const {db, sessions, create} = setup();
  const session = await create();
  saveNote(db, session.id, 'a', 'первая');
  expect(listNotes(db, session.id).map((note: any) => note.text)).toEqual(['первая']);
  saveNote(db, session.id, 'a', 'обновлённая');
  expect(listNotes(db, session.id).map((note: any) => note.text)).toEqual(['обновлённая']);
  deleteNote(db, session.id, 'a');
  expect(listNotes(db, session.id)).toEqual([]);
  saveNote(db, session.id, 'b', 'другая');
  sessions.delete(session.id);
  expect(listNotes(db, session.id)).toEqual([]);
});

test('после перезапуска ход с сессией harness продолжается автоматически', async () => {
  const first = setup();
  const s = await first.create();
  s.send('задача'); first.calls[0].start();
  const restored = setup(first.db);
  expect(restored.calls).toHaveLength(0);
  restored.sessions.resumePending();
  expect(restored.calls).toHaveLength(1);
  expect(restored.calls[0].options.resumeId).toBe('thread-1');
  expect(restored.calls[0].text).toBe('Secretary перезапустился посреди твоего хода. Продолжи работу с того места, где остановился; если всё уже сделано — коротко подведи итог.');
  expect(restored.sessions.get(s.id).info.status).toBe('running');
  restored.calls[0].start(); restored.calls[0].answer('готово'); await tick();
  expect(restored.sessions.get(s.id).info.status).toBe('idle');
  expect(restored.sessions.chatHistory(s.id, 20).some(m => m.kind === 'user' && m.text.includes('Secretary перезапустился'))).toBe(false);
});

test('после перезапуска ход без сессии harness остаётся прерванным', async () => {
  const first = setup();
  const s = await first.create();
  s.send('задача'); first.calls[0].options.onDispatching();
  const restored = setup(first.db);
  restored.sessions.resumePending();
  expect(restored.sessions.get(s.id).info.status).toBe('interrupted');
  expect(restored.calls).toHaveLength(0);
});

test('черновик сохраняется и удаляется вместе с Session', async () => {
  const {db, sessions, create} = setup();
  const session = await create();
  expect(getDraft(db, session.id)).toBe('');
  saveDraft(db, session.id, 'текст');
  expect(getDraft(db, session.id)).toBe('текст');
  saveDraft(db, session.id, '');
  expect(db.query('SELECT * FROM drafts WHERE session_id = ?').get(session.id)).toBeNull();
  saveDraft(db, session.id, 'снова');
  sessions.delete(session.id);
  expect(db.query('SELECT * FROM drafts WHERE session_id = ?').get(session.id)).toBeNull();
});

test('приём сообщения очищает только отправленную версию черновика в транзакции очереди', async () => {
  const {db, create, published} = setup();
  const session = await create();
  const first = saveDraft(db, session.id, 'текст');
  const key = crypto.randomUUID();
  const send = (draftId:string) => session.send('текст', [], { inputFiles: [], clientMessageId: key, ownerInput: {draftId} });
  db.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON message_receipts BEGIN SELECT RAISE(ABORT, 'rejected'); END");
  expect(() => send(first.draftId)).toThrow('rejected');
  expect(draftState(db, session.id)).toEqual(first);
  db.exec('DROP TRIGGER reject_receipt');
  send(first.draftId);
  expect(getDraft(db, session.id)).toBe('');
  expect(published.filter(e => e.type === 'draftChanged')).toEqual([expect.objectContaining({accepted:first.draftId, revision:2, text:''})]);
  saveDraft(db, session.id, 'текст', first.draftId);
  expect(getDraft(db, session.id)).toBe('');
  const next = saveDraft(db, session.id, 'текст');
  send(next.draftId);
  session.send('текст', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {draftId:first.draftId} });
  saveDraft(db, session.id, 'текст', first.draftId, 0);
  expect(draftState(db, session.id)).toEqual(next);
});

test('сжатие требует свободную непустую Session и сохраняет событие harness', async () => {
  const { calls, create } = setup();
  const s = await create();
  await expect(s.compact()).rejects.toThrow('Нет контекста');
  s.send('привет'); calls[0].start();
  await expect(s.compact()).rejects.toThrow('Сессия работает');
  calls[0].answer('ответ'); await tick();
  const compact = s.compact();
  expect(calls[1].options.compact).toBe(true);
  expect(calls[1].options.resumeId).toBe('thread-1');
  expect(calls[1].text).toBe('/compact');
  calls[1].start();
  calls[1].options.onEvent({type:'system', subtype:'compact_boundary'});
  calls[1].end(true); await compact;
  expect(s.events().some(e => e.subtype === 'compact_boundary')).toBe(true);
  expect(s.info.status).toBe('idle');
  expect(history(s)).toEqual(['user привет']);
});

test('лимит после ACK создаёт событие и отчёт без автоматического продолжения', async () => {
  const { db, calls, sessions, create } = setup();
  const child = await create({parentId: 1, harness: 'codex'});
  const reset = Date.now() + 3600_000;
  child.send('задача'); calls[0].start();
  const error = {codexErrorInfo:'usageLimitExceeded', resetsAt: Math.floor(reset / 1000)};
  calls[0].options.onEvent({method:'error', params:{willRetry:false, error}});
  calls[0].options.onEvent({method:'turn/completed', params:{turn:{status:'failed', error}}});
  calls[0].end(false); await tick();
  const at = Math.floor(reset / 1000) * 1000;
  expect(child.events().filter(e => e.type === 'usage_limit')).toEqual([{type:'usage_limit', resetsAt:at}]);
  expect(calls[1].text).toContain(`[report #${child.id} codex /tmp] Упёрся в лимит подписки`);
  expect(sessions.get(1).queue.list()[0].report?.id).toBe(child.id);
  calls[1].start();
  expect(chatPage(db, 1).messages.at(-1)).toMatchObject({kind:'report', report:{id:child.id}});
  const restored = new Sessions(db, {turns:{claude: async () => true, codex: async () => true}, checkModel:async () => {}, onEvent() {}, onChange() {}});
  restored.load('/home/u/.secretary');
  const schedules = restored.schedules.list([child.id]);
  expect(schedules).toHaveLength(0);
  sessions.schedules.tick(at + 60_000);
  expect(calls).toHaveLength(2);
});

// Реальная ошибка Worker: OpenCode отклоняет session/prompt JSON-RPC ошибкой provider.quota, адаптер делает её сообщением события error.
const quotaError = () => new Error(JSON.stringify({
  code: -32603,
  message: 'Internal error: OpenCode Go usage limit reached (5-hour, resets in 1h 7m). To keep going now, turn on Extra Usage or upgrade to Go Plus at https://opencode.ai/console/',
  data: { service: 'session', errorName: 'provider.quota' },
}));

test('OpenCode quota: ход падает как лимит, задача уходит один раз, сброс не создаёт новый ход', async () => {
  const { db, calls, sessions, create } = setup();
  const child = await create({ parentId: 1 });
  child.send('задача'); calls[0].start();
  const before = Date.now();
  calls[0].fail(quotaError()); await tick();

  expect(child.events().filter(e => e.type === 'usage_limit')).toHaveLength(1);
  const limit = child.events().find(e => e.type === 'usage_limit');
  // resets in 1h 7m, посчитано от времени падения хода
  expect(limit.resetsAt).toBeGreaterThanOrEqual(before + 67 * 60_000);
  expect(limit.resetsAt).toBeLessThanOrEqual(Date.now() + 67 * 60_000);
  // сырая ошибка осталась в журнале сессии
  expect(child.events().some(e => e.type === 'error' && e.message.includes('provider.quota'))).toBe(true);
  // исходная задача ушла в harness ровно один раз и не повторяется
  expect(history(child).filter(t => t === 'user задача')).toHaveLength(1);
  // родитель получил понятный отчёт со временем сброса, а не сырую ошибку
  expect(calls).toHaveLength(2);
  expect(calls[1].text).toContain(`[report #${child.id} claude /tmp] Упёрся в лимит подписки, сброс в`);
  expect(calls[1].text).not.toContain('provider.quota');
  expect(calls[1].text).not.toContain('Ход упал');

  expect(sessions.schedules.list([child.id])).toHaveLength(0);
  sessions.schedules.tick(limit.resetsAt + 60_000);
  expect(calls).toHaveLength(2);
});

test('rate limit без квоты не создаёт продолжения', async () => {
  const { calls, sessions, create } = setup();
  const child = await create();
  child.send('задача'); calls[0].start();
  calls[0].options.onEvent({type:'result', is_error:true, result:'Rate limit reached'});
  calls[0].end(false); await tick();
  expect(sessions.schedules.list([child.id])).toHaveLength(0);
  expect(child.events().some(e=>e.type === 'usage_limit')).toBe(false);
});

test('при ошибке хода родитель получает один понятный отчёт без сырого текста', async () => {
  const { calls, create } = setup();
  const parent = await create();
  const child = await create({ parentId: parent.id });
  child.send('задача'); calls[0].start(); calls[0].fail(); await tick();
  expect(calls).toHaveLength(2);
  expect(calls[1].text).toBe(`[report #${child.id} claude /tmp] Ход упал: Неожиданная ошибка — попробуйте повторить. Если повторяется, загляните в журнал службы на Host.`);
  expect(calls[1].text).not.toContain('spawn failed');
});

test('перезапуск сбрасывает opencode-сессии на session/new, остальные не трогает', async () => {
  const db = openDatabase(':memory:');
  const noop: Turn = async () => true;
  const options = { turns: { claude: noop, codex: noop, opencode: noop }, checkModel: async () => {}, onEvent() {}, onChange() {} };
  const sessions = new Sessions(db, options);
  sessions.load('/home/u/.secretary');
  const opencode = await sessions.create({ harness: 'opencode', model: 'm', reasoning: null, folder: '/tmp', parentId: 1 });
  const claude = await sessions.create({ harness: 'claude', model: 'm', reasoning: null, folder: '/tmp', parentId: 1 });
  db.query('UPDATE sessions SET harness_session_id = ? WHERE id = ?').run('opencode-session', opencode.id);
  db.query('UPDATE sessions SET harness_session_id = ? WHERE id = ?').run('claude-thread', claude.id);
  const restored = new Sessions(db, options);
  restored.load('/home/u/.secretary');
  // Следующий ход opencode пойдёт через session/new с историей из базы, а не через отравленный resume.
  expect(restored.get(opencode.id).info.harness_session_id).toBeNull();
  expect((db.query('SELECT harness_session_id AS h FROM sessions WHERE id = ?').get(opencode.id) as { h: unknown }).h).toBeNull();
  expect(restored.get(claude.id).info.harness_session_id).toBe('claude-thread');
});

test('agy: сессия выбирается, продолжает контекст и при смене harness получает историю', async () => {
  const { calls, sessions, create } = setup();
  const s = await create({ harness: 'agy', model: 'gemini-4-neon-high', reasoning: null });
  expect(sessions.harnesses).toContain('agy');
  s.send('первый'); calls[0].start(); calls[0].answer('ответ'); await tick();
  expect(s.info).toMatchObject({ harness: 'agy', harness_session_id: 'thread-1' });
  s.send('второй'); calls[1].start(); calls[1].answer('ok'); await tick();
  expect(calls[1].options.resumeId).toBe('thread-1');
  await sessions.configure(s.id, { harness: 'claude', model: 'sonnet', reasoning: null });
  expect(s.info.harness_session_id).toBeNull();
  s.send('третий'); calls[2].start(); calls[2].answer('ok'); await tick();
  expect(calls[2].options.resumeId).toBeNull();
  expect(calls[2].text).toContain('Пользователь: первый');
});

test('первая agy-only сессия получает модель по умолчанию', () => {
  const sessions = new Sessions(openDatabase(':memory:'), { turns: { agy: async () => true }, checkModel: async () => {}, onEvent() {}, onChange() {} });
  sessions.load('/home/u/.secretary');
  expect(sessions.get(1).info).toMatchObject({ harness: 'agy', model: '', reasoning: null });
});

test('первая OpenCode-сессия сохраняет Developer default при пустом allowlist', () => {
  const db = openDatabase(':memory:');
  const noop: Turn = async () => true;
  const oldModels = process.env.SECRETARY_OPENCODE_MODELS;
  for (const value of [undefined, ' ,  ']) {
    if (value === undefined) delete process.env.SECRETARY_OPENCODE_MODELS;
    else process.env.SECRETARY_OPENCODE_MODELS = value;
    const sessions = new Sessions(openDatabase(':memory:'), { turns: { opencode: noop }, checkModel: async () => {}, onEvent() {}, onChange() {} });
    sessions.load('/home/u/.secretary');
    expect(sessions.get(1).info).toMatchObject({ id: 1, harness: 'opencode', model: 'pag/muse-spark-1.3-contributor', reasoning: 'high' });
  }
  if (oldModels === undefined) delete process.env.SECRETARY_OPENCODE_MODELS;
  else process.env.SECRETARY_OPENCODE_MODELS = oldModels;
});

test('первая Hosted OpenCode-сессия выбирает разрешённую модель без effort', () => {
  const oldModels = process.env.SECRETARY_OPENCODE_MODELS;
  process.env.SECRETARY_OPENCODE_MODELS = ' orcarouter/free, other/model ';
  const sessions = new Sessions(openDatabase(':memory:'), { turns: { opencode: async () => true }, checkModel: async () => {}, onEvent() {}, onChange() {} });
  sessions.load('/home/u/.secretary');
  expect(sessions.get(1).info).toMatchObject({ id: 1, harness: 'opencode', model: 'orcarouter/free', reasoning: null });
  if (oldModels === undefined) delete process.env.SECRETARY_OPENCODE_MODELS;
  else process.env.SECRETARY_OPENCODE_MODELS = oldModels;
});

test('удалённая Session не оставляет сообщения в recall', async () => {
  const { db, calls, create, sessions } = setup();
  const old = await create();
  old.send('уникальный удаляемый факт'); calls[0].start(); calls[0].answer('готово'); await tick();
  expect(recall(db, old.id, 'удаляемый')).toHaveLength(1);
  sessions.delete(old.id);
  expect(recall(db, old.id, 'удаляемый')).toEqual([]);
  const next = await create();
  expect(recall(db, next.id, 'удаляемый')).toEqual([]);
  db.close();
});

test('успешный ответ без подтверждения не объявляется завершённой задачей', async () => {
  const { calls, create } = setup();
  const s = await create();
  const reports: string[] = [];
  s.onComplete = answer => reports.push(answer);
  s.send('задача');
  calls[0].end(true); await tick();
  expect(s.info.status).toBe('interrupted');
  expect(s.queue.list().map(m => m.text)).toEqual(['задача']);
  expect(reports).toEqual([]);
  expect(calls).toHaveLength(1);
});

test('поздний ответ остановленного хода не создаёт отчёт о выполнении', async () => {
  const { calls, create } = setup();
  const s = await create();
  const reports: string[] = [];
  s.onComplete = answer => reports.push(answer);
  s.send('старая'); calls[0].start();
  s.stop(); s.send('новая');
  calls[0].answer('устарело'); await tick();
  expect(reports).toEqual([]);
  expect(calls[1].text).toBe('новая');
  calls[1].start(); calls[1].answer('готово'); await tick();
  expect(reports).toEqual(['готово']);
});

test('расписание возобновляет остановленную Session и не теряет очередь', async () => {
  const { calls, create, sessions } = setup();
  const s = await create();
  s.stop();
  const now = Date.now();
  sessions.schedules.add(s.id, 'задача', undefined, new Date(now + 1000).toISOString(), now);
  sessions.schedules.tick(now + 1000);
  expect(calls).toHaveLength(1);
  calls[0].start(); calls[0].answer('готово'); await tick();
  expect(s.info.status).toBe('idle');
  expect(s.queue.length).toBe(0);
});

test('ограниченная сырая история сохраняет хронологию', async () => {
  const { create } = setup();
  const s = await create();
  for (let i = 0; i < 10; i++) s.emit({type:'system', i});
  expect(s.events(2)).toEqual([{type:'system', i:8}, {type:'system', i:9}]);
  expect(s.events()).toHaveLength(10);
});

test('повтор после потерянного ACK не создаёт ещё одну задачу, даже после рестарта', async () => {
  const before = setup();
  const s = await before.create();
  const id = crypto.randomUUID();
  s.send('задача', undefined, { clientMessageId: id });
  s.send('задача', undefined, { clientMessageId: id });
  expect(before.calls).toHaveLength(1);
  expect(s.queue.list()).toHaveLength(1);
  before.calls[0].start(); before.calls[0].answer('готово'); await tick();
  const after = setup(before.db);
  const restored = after.sessions.get(s.id);
  restored.send('задача', undefined, { clientMessageId: id });
  expect(after.calls).toHaveLength(0);
  expect(history(restored)).toEqual(['user задача']);
  expect(() => restored.send('другая задача', undefined, { clientMessageId: id })).toThrow('id сообщения');
  const other = await after.create();
  expect(() => other.send('задача', undefined, { clientMessageId: id })).toThrow('id сообщения');
  after.sessions.delete(s.id);
  expect(before.db.query('SELECT * FROM message_receipts').all()).toEqual([]);
});

test('идентификатор потерянного ACK не повторяет ход с неопределённой доставкой', async () => {
  const before = setup();
  const s = await before.create();
  const id = crypto.randomUUID();
  s.send('задача', undefined, { clientMessageId: id });
  before.calls[0].options.onDispatching();
  const after = setup(before.db);
  const restored = after.sessions.get(s.id);
  restored.send('задача', undefined, { clientMessageId: id });
  expect(after.calls).toHaveLength(0);
  expect(history(restored)).toEqual(['delivery_uncertain задача']);
  expect(chatPage(before.db, s.id).messages).toMatchObject([{ kind: 'uncertain', clientMessageId: id }]);
});

test('после удаления родителя Worker не получает расширенные полномочия', async () => {
  const { db, calls, create, sessions } = setup();
  const parent = await create();
  const child = await create({parentId:parent.id});
  child.send('работа'); calls[0].start();
  expect(calls[0].options.mcpRole).toBe('worker');
  sessions.delete(parent.id);
  expect(calls[0].options.mcpToken).toBeTruthy();
  expect(sessions.authorizeMcp(child.id, 'Bearer ' + calls[0].options.mcpToken)).toBe(false);
  calls[0].answer('готово'); await tick();
  child.send('новая задача');
  expect(calls[1].options.mcpRole).toBe('worker');
  expect(calls[1].options.mcpToken).toBeUndefined();
  expect(child.info.orphaned_worker).toBe(1);
  calls[1].start(); calls[1].answer('готово'); await tick();
  expect(setup(db).sessions.get(child.id).context.mcpRole).toBe('worker');
});

test('удалённый id Session не адресует новую Session даже после рестарта', async () => {
  const before = setup();
  const old = await before.create();
  before.sessions.delete(old.id);
  const after = setup(before.db);
  const next = await after.create();
  expect(next.id).toBeGreaterThan(old.id);
  expect(() => after.sessions.get(old.id)).toThrow('Сессия не найдена');
});

function machines(db = openDatabase(':memory:')) {
  const node = { id: 'n', name: 'Mac', home: '/Users/u', platform: 'darwin', online: true, harnesses: ['claude'] };
  const routes: string[] = [];
  const env = setup(db, undefined, turn => ({
    list: () => [node],
    turn(id, session, harness) {
      routes.push([id, session, harness].join('/'));
      return turn;
    },
  }));
  return { ...env, node, routes };
}

test('Windows: маршрут и формат папки задаёт привязанная Node', async () => {
  const { create, node, calls, routes } = machines();
  const folder = 'C:\\Users\\Demo Name\\work';
  for (const nodeId of [null, 'n', 'missing'])
    await expect(create({ nodeId, folder, platform: 'win32' })).rejects.toThrow();
  node.platform = 'win32';
  await expect(create({ nodeId: 'n', folder: '/tmp', platform: 'linux' })).rejects.toThrow();
  const s = await create({ nodeId: 'n', folder });
  node.platform = 'linux';
  s.send('test');
  expect(routes).toEqual([]);
  expect(calls).toHaveLength(0);
  node.platform = 'win32';
  s.resumePending();
  expect(routes).toEqual(['n/' + s.id + '/claude']);
  expect(calls[0].options.folder).toBe(folder);
  calls[0].start();
  calls[0].answer('ok');
});

test('локальные папки по-прежнему разрешаются от HOME, чужие Windows-пути не становятся локальными', async () => {
  const {create} = machines();
  for (const folder of ['~/project', 'project']) {
    expect((await create({folder})).info.folder).toBe(join(homedir(), 'project'));
  }
  for (const folder of ['C:/project', '\\\\server\\share', 'C:project'])
    await expect(create({folder})).rejects.toThrow();
});

test('Node сохраняет привязку, ждёт связи и получает ход Worker с отчётом родителю', async () => {
  const { sessions, create, node, routes, calls } = machines();
  expect(sessions.nodes).toEqual([node]);
  const parent = await create({ nodeId: 'n' });
  const worker = await create({ parentId: parent.id, folder: '/Users/u/work' });
  expect(worker.info.node_id).toBe('n');
  await expect(create({ parentId: parent.id, nodeId: null })).rejects.toThrow('Worker');
  node.online = false;
  worker.send('задача');
  sessions.resumePending();
  expect(calls).toHaveLength(0);
  node.online = true;
  sessions.resumePending(); sessions.resumePending();
  expect(routes).toEqual([`n/${worker.id}/claude`]);
  expect(calls[0].options).toMatchObject({ folder: '/Users/u/work', mcpRole: 'worker' });
  calls[0].start(); calls[0].answer('готово'); await tick();
  expect(routes[1]).toBe(`n/${parent.id}/claude`);
  expect(calls[1].text).toContain('готово');
});

test('Host проверяет текущий лимит Node до записи в очередь и принимает повтор после обновления', async () => {
  const {node, sessions, create, calls} = machines();
  node.harnesses = ['codex'];
  const session = await create({nodeId:'n', harness:'codex'});
  const photos = Array(20).fill({type:'image/png', data:'iVBORw0KGgo='});
  const id = crypto.randomUUID();
  const send = () => session.send('серия', photos, { inputFiles: [], clientMessageId: id });
  Object.assign(node, {maxImages:4});
  expect(sessions.nodes[0].maxImages).toBe(4);
  expect(send).toThrow(NodeImagesRejected);
  expect(send).toThrow('4');
  node.online = false;
  expect(send).toThrow('подключите');
  Object.assign(node, {online:true, maxImages:0});
  expect(send).toThrow('обновите');
  expect(session.queue.length).toBe(0);
  expect(calls).toHaveLength(0);
  Object.assign(node, {maxImages:20});
  send();
  expect(calls[0].images).toEqual(photos);
  calls[0].start();
  calls[0].answer('готово');
  await tick();
});

test('Node отклоняет неверные настройки и вложения до очереди', async () => {
  const { sessions, create, calls } = machines();
  await expect(create({ nodeId: 'lost' })).rejects.toThrow();
  await expect(create({ nodeId: 'n', folder: '~/work' })).rejects.toThrow();
  const s = await create({ nodeId: 'n' });
  await expect(sessions.configure(s.id, { harness: 'codex', model: 'm', reasoning: null })).rejects.toThrow();
  expect(() => s.send('x', [{}])).toThrow(/Node/);
  expect(() => s.send('x', [], { inputFiles: [{}] })).toThrow(/Node/);
  expect(s.queue.length).toBe(0);
  expect(calls).toHaveLength(0);
});

for (const accepted of [false, true]) for (const restart of [false, true]) {
  test(`Node не повторяет ход при разрыве, accepted=${accepted}, restart=${restart}`, async () => {
    const env = machines();
    const s = await env.create({ nodeId: 'n' });
    s.send('один');
    const old = env.calls[0];
    old.options.onSessionId('remote');
    if (accepted) old.options.onAccepted();
    s.send('два');
    env.node.online = false;
    if (!restart) { old.fail(); await tick(); }
    else {
      const local = setup(env.db);
      local.sessions.resumePending();
      expect(local.calls).toHaveLength(0);
    }
    const next = restart ? machines(env.db) : env;
    next.node.online = true;
    next.sessions.resumePending(); next.sessions.resumePending();
    const current = next.sessions.get(s.id);
    expect(history(current)).toEqual([accepted ? 'user один' : 'delivery_uncertain один']);
    expect(next.calls.map(c => c.text)).toEqual(restart ? ['два'] : ['один', 'два']);
    expect(next.calls.at(-1)!.options.resumeId).toBe('remote');
    if (!restart) {
      old.options.onSessionId('late');
      old.options.onEvent({type:'result', result:'late'});
      expect(current.info.harness_session_id).toBe('remote');
      expect(current.events().some(e => e.result === 'late')).toBe(false);
    }
  });
}

test('Node проверяет доступность harness заново, остановка отменяет очередь и активный ход', async () => {
  const { sessions, create, calls, node } = machines();
  const s = await create({ nodeId: 'n' });
  expect(() => sessions.getLocal(s.id)).toThrow(/Host/);
  expect(sessions.getLocal(1).id).toBe(1);
  node.harnesses = [];
  s.enqueueScheduled('по расписанию', () => {});
  sessions.resumePending();
  expect(calls).toHaveLength(0);
  sessions.stop(s.id);
  node.harnesses = ['claude'];
  sessions.resumePending();
  expect(calls).toHaveLength(0);
  s.send('первое');
  s.send('срочное', [], { immediate: true });
  expect(calls[0].options.interrupt.aborted).toBe(true);
  node.online = false;
  calls[0].end(false); await tick();
  expect(s.info.status).toBe('interrupted');
  node.online = true;
  sessions.resumePending();
  expect(calls[1].text).toBe('срочное');
  sessions.stop(s.id);
  expect(calls[1].options.stop.aborted).toBe(true);
  calls[1].end(false); await tick();
  expect(history(s)).toEqual(['cancelled по расписанию', 'delivery_uncertain первое', 'delivery_uncertain срочное']);
  sessions.delete(s.id);
  sessions.resumePending();
  expect(calls).toHaveLength(2);
});

test('сжатие использует ту же Node и обновлённые настройки', async () => {
  const { sessions, create, calls, node, routes } = machines();
  const s = await create({ nodeId: 'n' });
  await sessions.configure(s.id, { harness: 'claude', model: 'new', reasoning: 'high' });
  s.send('задача');
  calls[0].start(); calls[0].answer('ответ'); await tick();
  node.online = false;
  await expect(s.compact()).rejects.toThrow();
  node.online = true;
  const compact = s.compact();
  expect(calls[1].options).toMatchObject({ compact: true, resumeId: 'thread-1', model: 'new', reasoning: 'high' });
  expect(routes).toEqual(Array(2).fill(`n/${s.id}/claude`));
  calls[1].end(true); await compact;
  expect(s.info.status).toBe('idle');
});

test('после закрытия SQLite сохраняются Node, квитанция и только неотправленная очередь', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'node-restart-'));
  const path = join(dir, 'host.sqlite');
  let db = openDatabase(path);
  try {
    const first = machines(db);
    const s = await first.create({ nodeId: 'n' });
    const receipt = crypto.randomUUID();
    s.send('первое', [], { inputFiles: [], clientMessageId: receipt });
    expect(first.calls).toHaveLength(1);
    s.send('следующее');
    db.close();
    db = openDatabase(path);
    const second = machines(db);
    const restored = second.sessions.get(s.id);
    expect(restored.info.node_id).toBe('n');
    expect(restored.info.status).toBe('interrupted');
    expect(history(restored)).toEqual(['delivery_uncertain первое']);
    restored.send('первое', [], { inputFiles: [], clientMessageId: receipt });
    second.sessions.resumePending();
    expect(second.calls.map(c => c.text)).toEqual(['следующее']);
    expect(restored.queue.length).toBe(1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Hosted оставляет на Node только разрешённые harness и модели', async () => {
  const turn: Turn = async () => true;
  const node = { id:'n', name:'Mac', online:false, home:'/', harnesses:['claude','opencode'] };
  const sessions = new Sessions(openDatabase(':memory:'), {
    turns: { opencode:turn }, nodes:{ list:() => [node], turn:() => turn },
    checkModel: async () => {}, onEvent() {}, onChange() {},
  });
  const old = process.env.SECRETARY_OPENCODE_MODELS;
  try {
    process.env.SECRETARY_OPENCODE_MODELS = 'allowed';
    sessions.load('/home/u/.secretary');
    expect(sessions.nodes[0].harnesses).toEqual(['opencode']);
    const settings = { nodeId:'n', folder:'/work', harness:'opencode', model:'allowed', reasoning:null };
    await expect(sessions.create({...settings, harness:'claude'})).rejects.toThrow();
    await expect(sessions.create({...settings, model:'other'})).rejects.toThrow();
    const target = await sessions.create(settings);
    process.env.SECRETARY_OPENCODE_MODELS = 'other';
    expect(() => sessions.sendToSpecialist(target.id, 'test')).toThrow();
    expect(target.queue.length).toBe(0);
  } finally {
    if (old === undefined) delete process.env.SECRETARY_OPENCODE_MODELS;
    else process.env.SECRETARY_OPENCODE_MODELS = old;
  }
});

test('threadId выбирает только существующий видимый тред Specialist и сохраняет машину и папку', async () => {
  const { sessions, node, create, calls, routes } = machines();
  const local = await create({name:'Project'});
  const target = await create({name:'Project', nodeId:node.id, folder:'/remote', parentId:1});
  const worker = await create({parentId:target.id});
  const internal = await create({folder:'/home/u/.secretary/call-123'});
  const hidden = await create();
  sessions.setHidden(hidden.id, true);
  const removed = await create();
  sessions.delete(removed.id);
  const count = sessions.list().length;
  for (const id of [1, worker.id, hidden.id, internal.id, removed.id, String(target.id), null, undefined]) {
    expect(() => sessions.sendToSpecialist(id as number, 'wrong')).toThrow();
  }
  node.online = false;
  const options = {clientMessageId:crypto.randomUUID()};
  for (let i=0; i<2; i++) expect(sessions.sendToSpecialist(target.id, 'go', options)).toEqual({id:target.id, status:'queued'});
  expect(target.queue.length).toBe(1);
  expect(calls).toHaveLength(0);
  expect(sessions.list()).toHaveLength(count);
  expect(local.queue.length).toBe(0);
  node.online = true;
  sessions.resumePending(node.id);
  expect(routes).toEqual(['n/' + target.id + '/claude']);
  expect(calls[0].options.folder).toBe('/remote');
  expect(calls[0].text).toBe('go');
});

test('cancelQueued отменяет только ожидающее пользовательское сообщение на Node', async () => {
  const { create, calls, db } = machines();
  await expect(create({ nodeId: 'n', folder: '' })).rejects.toThrow();
  const remote = await create({ nodeId: 'n' });
  remote.send('в пути');
  remote.send('лишнее');
  remote.send('следом');
  const [active, waiting] = remote.queue.list();
  expect(() => remote.cancelQueued(active.id)).toThrow();
  remote.cancelQueued(waiting.id);
  expect(() => remote.cancelQueued(waiting.id)).toThrow();
  expect(history(remote)).toEqual(['cancelled лишнее']);
  expect(chatPage(db, remote.id).messages.at(-1)).toMatchObject({kind:'cancelled', byOwner:true});
  calls[0].start();
  calls[0].end(true);
  await tick();
  expect(calls[1].text).toBe('следом');
  const local = await create();
  local.send('один');
  local.send('два');
  expect(() => local.cancelQueued(local.queue.list()[1].id)).toThrow();
  expect(pending(db)).toBe(3);
});

test('revoke закрывает очередь, гонку создания и расписания, повторное имя не меняет привязку', async () => {
  const db = openDatabase(':memory:');
  const nodes = new Nodes(db, () => {});
  const body = JSON.stringify(nodes.issue('Mac'));
  const { id } = await (await nodes.pair(new Request('http://localhost/node/pair', {
    method: 'POST', body, headers: { 'content-length': String(body.length) },
  }))).json();
  const { create, sessions } = setup(db, undefined, () => nodes);
  const socket = { send: (raw:string) => {
    const frame=JSON.parse(raw);
    if(frame.type==='prepareFolder') nodes.receive(id,socket,JSON.stringify({type:'folderReady',requestId:frame.requestId,ok:true}));
    return 1;
  }, close() {} };
  nodes.connect(id, socket);
  nodes.receive(id, socket, JSON.stringify({ type: 'hello', prepareFolder:true, platform: 'linux', home: '/', harnesses: ['claude'] }));
  const s = await create({ nodeId: id });
  s.send('в пути');
  s.send('ждёт');
  sessions.schedules.add(s.id, 'задача', '* * * * *', undefined);
  const race = create({ nodeId: id });
  const configure = sessions.configure(s.id, { harness: 'claude', model: 'new', reasoning: null });
  nodes.revoke(id);
  const results = await Promise.allSettled([race, configure]);
  expect(results.map(result => result.status)).toEqual(["rejected", "rejected"]);
  expect(s.info.model).toBe('m');
  expect(sessions.schedules.list([s.id])[0].next_run).toBeNull();
  expect(() => s.send('новое')).toThrow();
  expect(() => sessions.schedules.add(s.id, 'ещё', '* * * * *', undefined)).toThrow();
  sessions.schedules.tick(Date.now() + 120000);
  expect(history(s)).toEqual(['delivery_uncertain в пути', 'cancelled ждёт']);
  expect(pending(db)).toBe(0);
  nodes.revoke(id);
  const restored = new Nodes(db, () => {});
  expect(restored.revoked()).toEqual([{ id, name: 'Mac' }]);
  db.run("INSERT INTO nodes(id,name,token_hash) VALUES('other','Mac','new')");
  expect(restored.list()).toMatchObject([{ id: 'other', name: 'Mac', online: false }]);
  // Crash after persisting revoke but before draining the queue.
  s.queue.add('старое', [], false);
  s.queue.add('без подтверждения', [], false);
  db.run('UPDATE pending_messages SET in_flight = 1 WHERE text = ?', ['без подтверждения']);
  const after = setup(db, undefined, () => restored).sessions.get(s.id);
  expect(after.info.node_id).toBe(id);
  expect(history(after).slice(-2)).toEqual(['delivery_uncertain без подтверждения', 'cancelled старое']);
  expect(() => after.send('повтор')).toThrow();
  expect(pending(db)).toBe(0);
});

test('очередь показывает отправляемое сообщение отдельно от ожидающих и возвращает ожидание после сбоя запуска', async () => {
  const { calls, create } = setup();
  const s = await create();
  s.send('ход');
  expect(s.queue.list()[0].delivering).toBe(true);
  s.send('после хода');
  expect(s.queue.list().map(m => [m.text, m.delivering])).toEqual([['ход', true], ['после хода', false]]);
  calls[0].start();
  expect(s.queue.list().map(m => [m.text, m.delivering])).toEqual([['после хода', false]]);
  calls[0].answer('ok'); await tick();
  expect(calls[1].text).toBe('после хода');
  expect(s.queue.list().map(m => [m.text, m.delivering])).toEqual([['после хода', true]]);
  calls[1].fail(); await tick();
  expect(s.info.status).toBe('interrupted');
  expect(s.queue.list().map(m => [m.text, m.delivering])).toEqual([['после хода', false]]);
  expect(s.queue.length).toBe(1);
});

test('Immediate message обходит застрявшую очередь без активного хода и не теряет её', async () => {
  const { calls, create } = setup();
  const s = await create();
  s.send('застряло');
  calls[0].fail(); await tick();
  expect(s.queue.list().map(m => m.text)).toEqual(['застряло']);
  s.send('срочно', undefined, { immediate: true });
  expect(calls[1].text).toBe('срочно');
  calls[1].start(); calls[1].answer('ok'); await tick();
  expect(calls[2].text).toBe('застряло');
  calls[2].start(); calls[2].answer('ok'); await tick();
  expect(history(s)).toEqual(['user срочно', 'user застряло']);
  expect(s.queue.length).toBe(0);
});

test('первый кадр очереди показывает запуск, следующее сообщение ждёт, прерывание сохраняет UUID', async () => {
  const { calls, sessions, published, db } = setup();
  const s = sessions.get(1);
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  s.send('ход', [], { inputFiles: [], clientMessageId: first });
  const text = '[report #1 codex /tmp] текст';
  s.send(text, [], { inputFiles: [], clientMessageId: second });
  const active = { clientMessageId: first, delivering: true };
  const waiting = { clientMessageId: second, delivering: false };
  expect(published.filter(e => e.type === 'queue').map(e => e.items)).toMatchObject([[active], [active, waiting]]);
  expect(calls).toHaveLength(1);
  s.interrupt();
  calls[0].end(false); await tick();
  const cancelled = { kind: 'cancelled', clientMessageId: first };
  expect(chatMessage(published.find(e => e.type === 'cancelled'))).toMatchObject(cancelled);
  expect(s.queue.list()).toMatchObject([{ clientMessageId: second, delivering: true }]);
  calls[1].start();
  const accepted = { kind: 'user', clientMessageId: second, text };
  expect(chatMessage(published.find(e => e.type === 'user'))).toMatchObject(accepted);
  calls[1].end(true); await tick();
  const restored = setup(db);
  restored.sessions.get(1).send('ход', [], { inputFiles: [], clientMessageId: first });
  expect(restored.calls).toHaveLength(0);
  expect(chatPage(db, 1).messages).toMatchObject([cancelled, accepted]);
});

test('повтор потерянного ACK возобновляет застрявшую очередь', async () => {
  const { calls, create, db } = setup();
  const s = await create();
  const id = crypto.randomUUID();
  s.send('задача', undefined, { clientMessageId: id });
  calls[0].fail(); await tick();
  const waiting = { clientMessageId: id, delivering: false };
  expect(s.queue.list()).toMatchObject([waiting]);
  expect(chatPage(db, s.id).messages).toMatchObject([{ kind: 'error', clientMessageIds: [id] }]);
  const after = setup(db);
  const restored = after.sessions.get(s.id);
  expect(restored.queue.list()).toMatchObject([waiting]);
  expect(calls).toHaveLength(1);
  restored.send('задача', undefined, { clientMessageId: id });
  expect(after.calls).toHaveLength(1);
  expect(after.calls[0].text).toBe('задача');
  after.calls[0].start(); after.calls[0].answer('ok'); await tick();
  expect(history(restored)).toEqual(['user задача']);
  expect(restored.queue.length).toBe(0);
});

test('повтор ACK принятого сообщения не запускает другую запись с тем же текстом', async () => {
  const { calls, create } = setup();
  const s = await create();
  const send = (id: string) => s.send('ещё', undefined, { clientMessageId: id });
  const old = crypto.randomUUID();
  send(old);
  calls[0].start();
  send(crypto.randomUUID());
  calls[0].answer('ok'); await tick();
  calls[1].fail(); await tick();
  const waiting = s.queue.list();
  send(old);
  expect(calls).toHaveLength(2);
  expect(s.queue.list()).toEqual(waiting);
  expect(s.info.status).toBe('interrupted');
});

test('после сбоя запуска срочное и обычное можно повторить по id очереди ровно один раз', async () => {
  const { calls, create } = setup();
  const s = await create();
  s.send('обычное');
  calls[0].fail(); await tick();
  s.send('срочное', undefined, { immediate: true });
  calls[1].fail(); await tick();
  expect(calls).toHaveLength(2);
  const [urgent, ordinary] = s.queue.list();
  s.sendQueued(urgent.id);
  expect(() => s.sendQueued(urgent.id)).toThrow();
  calls[2].start(); calls[2].answer('ok'); await tick();
  expect(calls[3].text).toBe('обычное');
  calls[3].fail(); await tick();
  s.sendQueued(ordinary.id);
  calls[4].start(); calls[4].answer('ok'); await tick();
  expect(history(s)).toEqual(['user срочное', 'user обычное']);
  expect(s.queue.length).toBe(0);
  expect(calls).toHaveLength(5);
});

function removeLaunchFlags(db: Database) {
  db.run(`UPDATE events SET json = json_remove(json, '$.launchFailed')
    WHERE json_extract(json, '$.status') = 'interrupted'`);
}

for (const legacy of [false, true]) {
  test(`сбой срочного запуска после принятого сообщения (старая БД: ${legacy})`, async () => {
    const { db, calls, create } = setup();
    const s = await create();
    s.send('первое');
    calls[0].start();
    s.send('срочно', undefined, { immediate: true });
    calls[0].end(false); await tick();
    calls[1].fail(); await tick();
    expect(s.events().at(-1)).toMatchObject({ status: 'interrupted', launchFailed: true });
    if (legacy) removeLaunchFlags(db);
    const first = setup(db);
    first.sessions.resumePending();
    expect(first.calls.map(c => c.text)).toEqual(legacy ? ['срочно'] : []);
    if (legacy) {
      first.calls[0].fail(); await tick();
      const second = setup(db);
      second.sessions.resumePending();
      expect(second.calls).toHaveLength(0);

      // Если оба хода старые, приём первого сообщения прерывает серию сбоев.
      removeLaunchFlags(db);
      const bothLegacy = setup(db);
      bothLegacy.sessions.resumePending();
      expect(bothLegacy.calls.map(c => c.text)).toEqual(['срочно']);
    }
  });

  test(`после ошибки /compact обычная очередь продолжается (старая БД: ${legacy})`, async () => {
    const { db, calls, create } = setup();
    const s = await create();
    s.send('первое');
    calls[0].start(); calls[0].answer('ok'); await tick();
    // Снимок в момент между записью interrupted и автоматическим запуском очереди.
    let snapshot!: Buffer;
    s.onEvent(event => {
      if (event.type === 'status' && event.status === 'interrupted') snapshot = db.serialize();
    });
    const compact = s.compact();
    s.send('обычное');
    calls[1].fail(); await compact;
    expect(calls[2].text).toBe('обычное');
    const restored = Database.deserialize(snapshot);
    const restart = setup(restored);
    expect(restart.sessions.get(s.id).events().at(-1)).toMatchObject({ status: 'interrupted', launchFailed: false });
    if (legacy) removeLaunchFlags(restored);
    restart.sessions.resumePending();
    expect(restart.calls.map(c => c.text)).toEqual(['обычное']);
  });

  test(`два рестарта не повторяют сбой запуска, но продолжают очередь после dispatch (старая БД: ${legacy})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'secretary-restart-'));
    const path = join(dir, 'test.sqlite');
    try {
      const { db, create, calls } = setup(openDatabase(path));
      const child = await create({ parentId: 1, harness: 'opencode' });
      child.send('задача');
      calls[0].options.onSessionId('thread');
      calls[0].fail(); await tick();
      expect(calls[1].text).toContain(`[report #${child.id}`);
      calls[1].start(); calls[1].answer('ok'); await tick();

      const other = await create();
      other.send('первое');
      calls[2].options.onDispatching();
      calls[2].fail(); await tick();
      // Рестарт между сохранением следующего сообщения и началом его хода.
      other.queue.add('следующее', [], false);
      if (legacy) {
        child.emit({ type: 'status', status: 'running' });
        child.emit({ type: 'error', message: 'spawn failed' });
        child.emit({ type: 'status', status: 'interrupted' });
        removeLaunchFlags(db);
      }

      db.close();
      const first = setup(openDatabase(path));
      first.sessions.resumePending();
      expect(first.calls.map(c => c.text)).toEqual(['следующее']);
      first.calls[0].start(); first.calls[0].answer('ok'); await tick();
      first.db.close();
      const second = setup(openDatabase(path));
      second.sessions.resumePending();
      expect(second.calls).toHaveLength(0);
      const restored = second.sessions.get(child.id);
      expect(restored.queue.list().map(m => m.text)).toEqual(['задача']);
      restored.sendQueued(restored.queue.list()[0].id);
      expect(second.calls.map(c => c.text)).toEqual(['задача']);
      second.calls[0].start();
      expect(history(restored)).toEqual(['user задача']);
      second.db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test('предпросмотр ACP не сохраняется, в истории один ответ', async () => {
  const { calls, create, published, db } = setup();
  const s = await create({ harness: 'opencode' });
  s.send('вопрос');
  const call = calls[0];
  call.start();
  call.options.onPreview?.('  NO_');
  call.options.onPreview?.('[report #2 claude /tmp] private');
  expect(s.preview).toBeUndefined();
  call.options.onPreview?.('начало');
  expect(s.preview).toBe('начало');
  call.options.onEvent({ type: 'opencode_result', text: 'начало и конец', stopReason: 'end_turn' });
  call.end(true);
  await tick();
  call.options.onPreview?.('поздно');
  expect(s.preview).toBeUndefined();
  expect(published.filter(e => e.type === 'agent_preview').map(e => e.text)).toEqual(['начало', null]);
  expect(s.events().some(e => e.type === 'agent_preview')).toBe(false);
  expect(chatPage(db, s.id).messages).toMatchObject([{ kind: 'user' }, { kind: 'agent', text: 'начало и конец' }]);
});

test('новая запись после сбоя возобновляет очередь при рестарте только до следующего сбоя', async () => {
  const { db, calls, create } = setup();
  const s = await create();
  s.send('первая');
  s.send('уже ждала');
  calls[0].fail(); await tick();
  const paused = setup(db);
  paused.sessions.resumePending();
  expect(paused.calls).toHaveLength(0);

  // Падение после commit очереди, до running.
  paused.sessions.get(s.id).queue.add('новая', [], false);
  const restart = setup(db);
  restart.sessions.resumePending();
  expect(restart.calls.map(c => c.text)).toEqual(['первая']);
  restart.calls[0].start(); restart.calls[0].answer('ok'); await tick();
  restart.calls[1].start(); restart.calls[1].answer('ok'); await tick();
  expect(restart.calls[2].text).toBe('новая');
  restart.calls[2].fail(); await tick();
  const again = setup(db);
  again.sessions.resumePending();
  expect(again.calls).toHaveLength(0);
});

for (const dispatched of [false, true]) {
  test(`старый UUID без pending_id не запускает очередь по совпадению текста (dispatch: ${dispatched})`, async () => {
    const { db, calls, create } = setup();
    const s = await create();
    const id = crypto.randomUUID();
    const send = (session: Session) => session.send('ещё', undefined, { clientMessageId: id });
    send(s);
    if (dispatched) calls[0].options.onDispatching();
    calls[0].fail(); await tick();
    if (dispatched) {
      s.send('ещё');
      calls[1].fail(); await tick();
    }
    db.run('UPDATE message_receipts SET pending_id = NULL');
    const restart = setup(db);
    const restored = restart.sessions.get(s.id);
    restart.sessions.resumePending();
    send(restored);
    expect(restart.calls).toHaveLength(0);
    expect(restored.queue.list()).toHaveLength(1);
    const [item] = restored.queue.list();
    expect(item.clientMessageId).toBeUndefined();
    restored.sendQueued(item.id);
    expect(restart.calls.map(c => c.text)).toEqual(['ещё']);
    restart.calls[0].start(); restart.calls[0].answer('ok'); await tick();
    expect(history(restored)).toEqual(dispatched ? ['delivery_uncertain ещё', 'user ещё'] : ['user ещё']);
  });
}

test('при рестарте срочная задача запускается только при доказанном добавлении после сбоя', async () => {
  const { db, calls, create } = setup();
  const s = await create();
  s.send('первая');
  calls[0].fail(); await tick();
  s.queue.add('срочная', [], true);
  const restart = setup(Database.deserialize(db.serialize()));
  restart.sessions.resumePending();
  expect(restart.calls.map(c => c.text)).toEqual(['срочная']);

  db.run("UPDATE events SET json = json_remove(json, '$.newestPendingId')");
  const legacy = setup(db);
  legacy.sessions.resumePending();
  expect(legacy.calls).toHaveLength(0);
});

test('CALL_PROMPT получает только голосовой ход Secretary с callId, в историю попадает исходный текст', async () => {
  const { sessions, calls, create } = setup();
  const secretary = sessions.get(1);
  const specialist = await create({parentId:1});
  const callId = crypto.randomUUID();
  secretary.send('вопрос', [], { voice: true, speechTarget: () => {}, inputFiles: [], callId });
  expect(calls[0].text).toBe('вопрос');
  expect(calls[0].options.systemPrompt.split(CALL_PROMPT)).toHaveLength(2);
  calls[0].start();
  expect(history(secretary)).toEqual(['user вопрос']);
  calls[0].answer('ответ'); await tick();
  secretary.send('голосовое', [], { voice: true });
  expect(calls[1].text).toBe('голосовое');
  calls[1].start(); calls[1].answer('ответ'); await tick();
  secretary.send('текст', [], { inputFiles: [], callId });
  expect(calls[2].text).toBe('текст');
  specialist.send('задача', [], { voice: true, speechTarget: () => {}, inputFiles: [], callId });
  expect(calls[3].text).toBe('задача');
  for (const call of calls.slice(1)) expect(call.options.systemPrompt ?? '').not.toContain(CALL_PROMPT);
});

test('звонки разделены по ходу, поздние ответы и обычные голосовые не смешиваются', async () => {
  const {db, sessions, calls, published} = setup();
  const live: any[] = [];
  const voice = new VoiceCalls(db, (event: any) => live.push(event.message));
  const socket = () => {};
  const session = sessions.get(1);
  const a = {id:1, callId:crypto.randomUUID()};
  const b = {id:1, callId:crypto.randomUUID()};
  session.send('до звонка', [], { voice: true });
  calls[0].start();
  voice.start(a, socket);
  session.send('первый', [], { immediate: true, voice: true, speechTarget: socket, inputFiles: [], callId: a.callId });
  voice.end({...a, durationMs:90000}, socket);
  voice.start(b, socket);
  session.send('второй', [], { immediate: true, voice: true, speechTarget: socket, inputFiles: [], callId: b.callId });
  session.send('отдельно', [], { immediate: true, voice: true });
  calls[0].answer('старый ответ'); await tick();
  calls[1].start();
  calls[1].options.onEvent({method:'item/completed', params:{item:{type:'agentMessage', text:'подождите'}}});
  calls[1].answer('один'); await tick();
  calls[2].start(); calls[2].answer('два'); await tick();
  calls[3].start(); calls[3].answer('три'); await tick();
  voice.close(socket);
  expect(live[1]).toEqual({...live[0], durationMs:90000});
  expect(live[3].cursor).toBe(live[2].cursor);
  expect(published.find(e => e.result === 'один').callId).toBe(a.callId);
  const restored = new VoiceCalls(db, () => {});
  expect(restored.transcript(a).messages).toEqual([
    {role:'user',text:'первый'}, {role:'assistant',text:'подождите'}, {role:'assistant',text:'один'},
  ]);
  expect(restored.transcript(b).messages).toEqual([{role:'user',text:'второй'}, {role:'assistant',text:'два'}]);
  expect(chatPage(db,1).messages.map(m => m.kind === 'call' ? m : m.text))
    .toEqual(['до звонка', {...live[1],hasTurns:true}, live[3], 'старый ответ', 'отдельно', 'три']);
  expect(sessions.chatHistory(1, 20)).toContainEqual({kind:'agent', text:'один'});
  expect(chatTranscript(db,1)).toContain('Агент: один');
});

test('звонок принадлежит соединению Secretary, после обрыва UUID нельзя использовать повторно', () => {
  const {db} = setup();
  const voice = new VoiceCalls(db, () => {});
  const socket = () => {};
  const cmd = {id:1, callId:crypto.randomUUID()};
  expect(() => voice.transcript(cmd)).toThrow('Звонок не найден');
  expect(() => voice.start({...cmd,id:2}, socket)).toThrow();
  expect(() => voice.start({...cmd,callId:'x'}, socket)).toThrow();
  voice.start(cmd, socket);
  voice.start(cmd, socket);
  expect(() => voice.transcript({...cmd,id:2})).toThrow();
  expect(() => voice.requireActive(cmd, () => {})).toThrow();
  expect(() => voice.end({...cmd,durationMs:-1}, socket)).toThrow();
  voice.close(socket);
  expect(() => voice.requireActive(cmd, socket)).toThrow();
  expect(() => voice.start(cmd, socket)).toThrow();
  expect(chatPage(db,1).messages).toHaveLength(1);
});

test('сохранённая очередь помнит звонок после перезапуска', async () => {
  const {db, sessions} = setup();
  const cmd = {id:1, callId:crypto.randomUUID()};
  const socket = () => {};
  const voice = new VoiceCalls(db, () => {});
  voice.start(cmd, socket);
  sessions.get(1).send('[Голосовое 0:05] в очереди', [], { voice: true, speechTarget: socket, inputFiles: [], callId: cmd.callId });
  voice.end({...cmd,durationMs:1234}, socket);
  const restarted = setup(db);
  restarted.sessions.resumePending();
  restarted.calls[0].start(); restarted.calls[0].answer('готово'); await tick();
  expect(voice.transcript(cmd).messages).toEqual([{role:'user',text:'в очереди'}, {role:'assistant',text:'готово'}]);
  expect(chatPage(db,1).messages).toMatchObject([{kind:'call',durationMs:1234}]);
});

test('после открытия базы длинный звонок занимает одно место на границе страниц', () => {
  const folder = mkdtempSync(join(tmpdir(), 'call-history-'));
  const path = join(folder, 'history.sqlite');
  let db = openDatabase(path);
  try {
    const session = setup(db).sessions.get(1);
    const voice = new VoiceCalls(db, () => {});
    const cmd = {id:1, callId:crypto.randomUUID()};
    const socket = () => {};
    session.emit({type:'user', message:{content:'раньше'}});
    voice.start(cmd, socket);
    for (let i = 0; i < 205; i++) session.emit({type:'result', result:String(i), callId:cmd.callId});
    voice.end({...cmd, durationMs:90000}, socket);
    for (let i = 0; i < 19; i++) session.emit({type:'result', result:'после'});
    db.close();
    db = openDatabase(path);
    const page = chatPage(db,1);
    expect(page.hasMore).toBe(true);
    expect(page.messages[0]).toMatchObject({kind:'call', callId:cmd.callId, durationMs:90000});
    expect(chatPage(db,1,page.messages[0].cursor).messages).toMatchObject([{kind:'user',text:'раньше'}]);
    expect(new VoiceCalls(db, () => {}).transcript(cmd).messages).toHaveLength(205);
  } finally {
    db.close();
    rmSync(folder, {recursive:true});
  }
});

test('активный звонок отличается от прерванного после перезапуска, подтверждение не запускает ход', () => {
  const {db,sessions,calls} = setup();
  const cmd = {id:1,callId:crypto.randomUUID(),clientMessageId:crypto.randomUUID()};
  const socket = () => {};
  const voice = new VoiceCalls(db, () => {});
  voice.start(cmd, socket);
  expect(chatPage(db,1).messages[0]).toMatchObject({kind:'call',durationMs:null});
  expect(voice.receipt(cmd).received).toBe(false);
  sessions.get(1).send('вопрос', [], { voice: true, speechTarget: socket, inputFiles: [], clientMessageId: cmd.clientMessageId, callId: cmd.callId });
  const restarted = new VoiceCalls(db, () => {});
  expect(chatPage(db,1).messages[0]).toMatchObject({durationMs:null, interrupted:true});
  expect(restarted.receipt(cmd).received).toBe(true);
  expect(() => restarted.receipt({...cmd,id:2})).toThrow();
  expect(calls).toHaveLength(1);
});

async function voiceTask() {
  const folder = mkdtempSync(join(tmpdir(), 'task-'));
  const {db, sessions, calls, published} = setup(undefined, folder);
  const parent = sessions.get(1);
  const target = Object.assign(() => {}, {signal:new AbortController().signal});
  const callId = crypto.randomUUID();
  function say() {
    parent.send('реплика', [], { voice: true, speechTarget: target, inputFiles: [], clientMessageId: crypto.randomUUID(), callId });
    calls.at(-1)!.start();
  }
  say();
  const {taskId} = await sessions.callTasks.run({action:'start', message:'старое'});
  const child = sessions.get(taskId);
  calls[1].start();
  calls[0].answer('ок');
  await tick();
  say();
  return {
    db, calls, published, parent, child, say,
    update: () => sessions.callTasks.run({action:'update', taskId, message:'новое'}),
    cancel: () => sessions.callTasks.run({action:'cancel', taskId}),
    [Symbol.dispose]() { rmSync(folder, {recursive:true, force:true}); },
  };
}

test('замена до доставки отчёта сохраняет историю, но запускает чистый контекст один раз', async () => {
  using p = await voiceTask();
  p.calls[1].answer('OLDRESULT');
  await tick();
  expect(p.parent.queue.length).toBe(1);
  expect(unreadCounts(p.db).counts).toEqual({});
  expect((await p.update()).taskId).toBe(p.child.id);
  await p.update();
  expect(p.calls).toHaveLength(4);
  const latest = p.calls[3];
  expect(latest.options.resumeId).toBeNull();
  expect(latest.text).toBe('новое');
  latest.start();
  const oldId = p.child.events().find(e => e.type === 'user').clientMessageId;
  p.child.onComplete!('поздний отчёт', oldId);
  expect(p.parent.queue.length).toBe(0);
  p.calls[1].options.onSessionId('late');
  expect(p.child.info.harness_session_id).toBe('thread-4');
  expect(p.child.events().some(e => e.result === 'OLDRESULT')).toBe(true);
  latest.answer('NEWRESULT');
  await tick();
  await p.update();
  expect(p.calls).toHaveLength(4);
  expect(p.parent.queue.list().map(m => m.text)).toEqual([expect.stringContaining('NEWRESULT')]);
});

for (const action of ['update', 'cancel'] as const) {
  test(`${action} игнорирует поздний id и ошибку остановленного хода`, async () => {
    using p = await voiceTask();
    await p[action]();
    p.calls[1].options.onSessionId('late');
    p.calls[1].fail();
    await tick();
    expect(p.published.filter(e => e.type === 'error')).toEqual([]);
    expect(p.parent.queue.length).toBe(0);
    if (action === 'update') {
      expect(p.calls[3].options.resumeId).toBeNull();
      expect(p.calls[3].text).toBe('новое');
    } else {
      await p.cancel();
      p.calls[2].answer('ок');
      await tick();
      p.say();
      await expect(p.update()).rejects.toThrow('отменено');
    }
  });
}

test('после доставки отчёта замена явно отклоняется', async () => {
  using p = await voiceTask();
  p.calls[1].answer('готово');
  p.calls[2].answer('ок');
  await tick();
  p.calls[3].start();
  p.calls[3].answer('итог');
  await tick();
  p.say();
  await expect(p.update()).rejects.toThrow('отчёт');
  expect(p.calls).toHaveLength(5);
});

test('после перезапуска замена в очереди не получает старый результат', async () => {
  const { db, calls, create } = setup();
  const child = await create();
  child.send('первое задание');
  calls[0].start();
  calls[0].answer('OLDRESULT');
  await tick();
  child.send('ещё один ход');
  calls[1].start();
  child.stop();
  child.sendReplacement('актуальное задание', crypto.randomUUID());
  const restored = setup(db);
  restored.sessions.resumePending();
  expect(restored.calls.map(c => c.text)).toEqual(['актуальное задание']);
  expect(restored.calls[0].options.resumeId).toBeNull();
  expect(chatPage(db, child.id).messages.some(m => m.text === 'OLDRESULT')).toBe(true);
});

test('миграция звонка сохраняет порядок и повторы, повторное открытие не дублирует реплики', () => {
  const folder = mkdtempSync(join(tmpdir(), 'call-migration-'));
  const path = join(folder, 'history.sqlite');
  const callId = crypto.randomUUID();
  let db = new Database(path);
  try {
    db.run('CREATE TABLE events (session_id INTEGER NOT NULL, json TEXT NOT NULL, time TEXT NOT NULL)');
    db.run('CREATE TABLE voice_calls (id TEXT PRIMARY KEY, duration_ms INTEGER)');
    db.run('INSERT INTO voice_calls VALUES (?, 5000)', [callId]);
    const question = {type:'user', message:{content:'[Голосовое 0:02] Алло'}};
    for (const event of [{type:'call_start'}, question, {type:'result', result:'Да'}, question]) {
      db.query('INSERT INTO events VALUES (1, ?, ?)').run(JSON.stringify({...event, callId}), new Date().toISOString());
    }
    db.close();
    db = openDatabase(path);
    setup(db).sessions.get(1).emit({type:'result', result:'Слышу', callId});
    db.close();
    db = openDatabase(path);
    expect(new VoiceCalls(db, () => {}).transcript({id:1, callId}).messages).toEqual([
      {role:'user', text:'Алло'}, {role:'assistant', text:'Да'},
      {role:'user', text:'Алло'}, {role:'assistant', text:'Слышу'},
    ]);
    expect(chatPage(db, 1).messages).toMatchObject([{kind:'call', callId, durationMs:5000}]);
    expect(db.query('SELECT count(*) AS n FROM events').get()).toEqual({n:5});
    // A previous release writes only events, even when call_turns exists.
    db.run("CREATE INDEX events_call ON events(json_extract(json, '$.callId')) WHERE json_extract(json, '$.callId') IS NOT NULL");
    db.query('INSERT INTO events VALUES (1, ?, ?)').run(JSON.stringify({...question, callId}), new Date().toISOString());
    db.close();
    db = openDatabase(path);
    const turns = new VoiceCalls(db, () => {}).transcript({id:1, callId}).messages;
    expect(turns).toHaveLength(5);
    expect(turns.at(-1)).toEqual({role:'user', text:'Алло'});
  } finally {
    db.close();
    rmSync(folder, {recursive:true});
  }
});

test('смена модели Secretary заблокирована и между репликами до завершения звонка', () => {
  const {db, sessions} = setup();
  const voice = new VoiceCalls(db, () => {});
  const socket = () => {};
  const change = () => sessions.get(1).configure('claude', 'sonnet-new', null);
  voice.start({id:1, callId:crypto.randomUUID()}, socket);
  expect(change).toThrow('Сначала завершите звонок');
  voice.close(socket);
  expect(change).not.toThrow();
});

test('срочный отчёт через Worker и Specialist не смешивается с голосовой очередью', async () => {
  const { sessions, calls, create, published } = setup();
  const secretary = sessions.get(1);
  const specialist = await create({ parentId: 1 });
  const worker = await create({ parentId: specialist.id });
  secretary.send('разговор', [], { voice: true, speechTarget: () => {} });
  calls[0].start();
  worker.send('проверь');
  calls[1].start(); calls[1].answer('проверено'); await tick();
  expect(calls[2].text).toContain('проверено');
  calls[2].start(); calls[2].answer('готово'); await tick();
  const speech = () => published.filter(event => event.type.startsWith('speech_')).map(event => event.type);
  expect(speech()).toEqual(['speech_start']);
  expect(calls[0].options.interrupt.aborted).toBe(false);
  // Recreate a previously promoted report in a legacy mixed queue.
  secretary.queue.promote(secretary.queue.list()[0].id, [], true);
  secretary.send('вопрос', [], { immediate: true, voice: true, speechTarget: () => {} });
  calls[0].end(false); await tick();
  expect(calls[3].text).toBe(`[report #${specialist.id} claude /tmp] готово`);
  calls[3].start();
  expect(speech()).toEqual(['speech_start', 'speech_end']);
  calls[3].answer('Нужно решение'); await tick();
  expect(calls[4].text).toBe('вопрос');
  expect(speech()).toEqual(['speech_start', 'speech_end', 'speech_start']);
  calls[4].start(); calls[4].end(true); await tick();
});

test('раннее прочтение относится к конкретному ответу, даже если текст повторяется', async () => {
  const { db, sessions, calls, published } = setup();
  const secretary = sessions.get(1);
  secretary.send('раз'); calls[0].start();
  calls[0].options.onEvent({type:'result', result:'**да**'});
  const first = chatPage(db, 1).messages.at(-1)!.cursor;
  sessions.replySeen(first);
  calls[0].end(true); await tick();
  expect(replyHello(db).replyCursor).toBe(first);
  expect(replies(db, 0)).toEqual({items:[], through:first, hasMore:false});
  expect(published.some(e => e.type === 'secretary_reply')).toBe(false);
  secretary.send('два'); calls[1].start(); calls[1].answer('**да**'); await tick();
  const cursor = chatPage(db, 1).messages.at(-1)!.cursor;
  expect(cursor).toBeGreaterThan(first);
  expect(replies(db, first).items).toEqual([{confirmed:true, cursor, text:'да'}]);
  for (const bad of [cursor + 1, -1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => replies(db, bad as number)).toThrow();
    expect(() => sessions.replySeen(bad as number)).toThrow();
  }
  for (const bad of [0, cursor + 1, chatPage(db, 1).messages[0].cursor])
    expect(() => sessions.replySeen(bad)).toThrow();
});

test('старая история не создаёт уведомлений, UUID и прочтение переживают перезапуск', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'replies-'));
  const path = join(dir, 'db');
  try {
    const old = new Database(path);
    old.run('CREATE TABLE events (session_id INTEGER, json TEXT, time TEXT)');
    old.run(`INSERT INTO events VALUES (1, '{"type":"result","result":"старое"}', '')`);
    old.close();
    const {db, calls, sessions} = setup(openDatabase(path));
    const host = replyHello(db).replyHost;
    expect(host).toMatch(/^[a-f0-9-]{36}$/);
    expect(replyHello(db).replyCursor).toBe(0);
    const send = async () => {
      sessions.get(1).send('вопрос');
      const call = calls.at(-1)!;
      call.start(); call.answer('повтор'); await tick();
      return replyHello(db).replyCursor;
    };
    const cursors = [];
    for (let i = 0; i < 13; i++) cursors.push(await send());
    const page = replies(db, 0);
    expect(page.hasMore).toBe(true);
    expect(page.through).toBe(page.items.at(-1)!.cursor);
    const last = await send();
    sessions.replySeen(cursors[11]);
    sessions.replySeen(cursors[11]);
    sessions.replySeen(last);
    db.close();
    const reopened = openDatabase(path);
    expect(replyHello(reopened)).toEqual({replyHost:host, replyCursor:last});
    const next = replies(reopened, page.through);
    expect(next.hasMore).toBe(false);
    expect(next.through).toBe(last);
    expect([...page.items, ...next.items].map(i => i.cursor)).toEqual(cursors.filter(c => c !== cursors[11]));
    expect(replies(reopened, last).items).toEqual([]);
    reopened.close();
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('служебные события и прерванные ходы не попадают в ответы', async () => {
  const {db, sessions, calls} = setup();
  for (const event of [
    {type:'result', result:'NO_REPLY'},
    {type:'result', result:'ошибка', is_error:true},
    {type:'result', result:'часть', terminal_reason:'aborted_streaming'},
    {method:'item/completed', params:{item:{type:'agentMessage', phase:'commentary', text:'план'}}},
    {method:'item/completed', params:{item:{type:'agentMessage', phase:'interim', text:'черновик'}}},
  ]) {
    sessions.get(1).send('вопрос');
    const call = calls.at(-1)!;
    call.start(); call.options.onEvent(event); call.end(true); await tick();
  }
  sessions.get(1).send('вопрос');
  const call = calls.at(-1)!;
  call.start(); call.options.onEvent({type:'result', result:'часть'});
  sessions.get(1).interrupt(); call.end(true); await tick();
  expect(replyHello(db).replyCursor).toBe(0);
  expect(replies(db, 0).items).toEqual([]);
});

test('прочтение в видимом чате подавляет только свою отложенную рассылку', async () => {
  const { db, sessions, calls, published } = setup();
  for (const text of ['один', 'два']) {
    sessions.get(1).send('вопрос');
    const call = calls.at(-1)!;
    call.start(); call.answer(text); await tick();
  }
  const live: object[] = [];
  const events = published.filter(e => e.type === 'secretary_reply');
  const pending = events.map(event => publishUnread(db, event, message => live.push(message)));
  sessions.replySeen(events[0].cursor);
  await Promise.all(pending);
  expect(live).toEqual([events[1]]);
});

test('после отчёта Specialist доставленный ответ переживает сбой хода и повторное открытие базы', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reply-'));
  const file = join(dir, 'history.sqlite');
  try {
    const { db, calls, sessions, published, create } = setup(openDatabase(file));
    sessions.setExperimentalMode(true);
    const child = await create({ parentId: 1 });
    child.send('задача');
    calls[0].start();
    calls[0].answer('результат');
    await tick();
    expect(calls[1].text).toContain('[report');
    expect(calls[1].options.systemPrompt).toContain('reply_to_user');
    calls[1].start();
    sessions.get(1).replyToUser('Итог');
    calls[1].fail();
    await tick();
    const page = chatPage(db, 1);
    expect(published.filter(e => e.type === 'secretary_reply')).toEqual([{
      type:'secretary_reply', replySource:'tool', text:'Итог', cursor:page.messages.find(m => m.text === 'Итог')!.cursor,
    }]);
    expect(page.messages.filter(m => m.kind === 'agent').map(m => m.text)).toEqual(['Итог']);
    db.close();
    const restarted = setup(openDatabase(file));
    expect(restarted.sessions.experimentalMode).toBe(true);
    expect(chatPage(restarted.db, 1)).toEqual(page);
    expect(restarted.published.filter(e => e.type === 'secretary_reply')).toEqual([]);
    restarted.db.close();
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('служебные события, прерванные ходы и NO_REPLY не дают запасного ответа', async () => {
  const { db, sessions, calls, published } = setup();
  sessions.setExperimentalMode(true);
  const main = sessions.get(1);
  for (const event of [
    {type:'result', result:' NO_REPLY '},
    {type:'result', result:'  '},
    {type:'result', result:'ошибка', is_error:true},
    {type:'result', result:'вложенный', parent_tool_use_id:'tool'},
    {type:'opencode_result', text:'частичный', stopReason:'cancelled'},
    {method:'item/completed', params:{item:{type:'agentMessage', phase:'commentary', text:'план'}}},
    {method:'item/completed', params:{item:{type:'agentMessage', phase:'interim', text:'черновик'}}},
    {type:'secretary_reply', text:'подмена'},
  ]) {
    main.send('проверка');
    const call = calls.at(-1)!;
    call.start();
    call.options.onEvent(event);
    call.end(true);
    await tick();
  }
  const compact = main.compact();
  expect(main.context.systemPrompt).not.toContain('reply_to_user');
  expect(calls.at(-1)!.options.systemPrompt).toBe(main.context.systemPrompt);
  expect(main.context.experimentalMode).toBe(false);
  expect(() => main.replyToUser('служебный')).toThrow();
  calls.at(-1)!.answer('служебный итог сжатия');
  await compact;
  main.send('стоп');
  const last = calls.at(-1)!;
  last.start();
  last.options.onEvent({type:'result', result:'черновик'});
  last.end(false);
  await tick();
  expect(published.filter(e => e.type === 'secretary_reply')).toEqual([]);
  expect(sessions.chatHistory(1, 50).filter(m => m.kind === 'agent')).toEqual([
    {kind:'agent',progress:true,text:'план'},
  ]);
  expect(chatPage(db,1,undefined,undefined,true).messages.filter(m=>m.kind==='agent')).toEqual([]);
});

test('после подтверждённого ответа рестарт не запускает ход, новый вопрос разрешает тот же ответ', async () => {
  const { sessions, db, calls } = setup();
  sessions.setExperimentalMode(true);
  sessions.get(1).send('вопрос');
  calls[0].start();
  sessions.get(1).replyToUser('Да');
  const restored = setup(db);
  restored.sessions.resumePending();
  expect(restored.calls).toHaveLength(0);
  const main=restored.sessions.get(1);
  expect(restored.published.filter(e => e.type === 'secretary_reply')).toEqual([]);
  main.send('ещё вопрос');
  restored.calls[0].start();
  main.replyToUser('Да');
  restored.calls[0].answer('Да');
  await tick();
  expect(restored.published.filter(e => e.type === 'secretary_reply')).toEqual([{type:'secretary_reply', replySource:'tool', text:'Да', cursor:expect.any(Number)}]);
  expect(chatPage(db, 1).messages.filter(m => m.kind === 'agent')).toHaveLength(2);
});

const codexMessage = (text: string, phase?: string) => ({
  method: 'item/completed', params: { item: { type: 'agentMessage', phase, text } },
});

for (const failure of ['EOF', 'исключение']) {
  test(`Codex сохраняет final_answer при обрыве до turn/completed (${failure})`, async () => {
    const { sessions, calls, published } = setup();
    sessions.setExperimentalMode(true);
    await sessions.configure(1, { harness: 'codex', model: 'gpt', reasoning: 'high' });
    const main = sessions.get(1);
    main.send('вопрос');
    calls[0].start();
    calls[0].options.onEvent(codexMessage('Итог', 'final_answer'));
    main.send('следующий');
    if (failure === 'EOF') calls[0].end(false);
    else calls[0].fail();
    await tick();
    expect(published.filter(e => e.type === 'secretary_reply')).toEqual([]);
    expect(statuses(main).slice(-2)).toEqual(['interrupted', 'running']);
    expect(calls[1].options.resumeId).toBe('thread-1');
    calls[1].start();
    calls[1].options.onEvent(codexMessage('Дальше', 'final_answer'));
    calls[1].end(true);
    await tick();
    expect(sessions.chatHistory(1, 50).filter(m => m.kind === 'agent').map(m => m.text)).toEqual(['Итог', 'Дальше']);
  });
}

test('обрыв Codex не раскрывает черновики, прерванные и внутренние ответы', async () => {
  const { sessions, calls, published } = setup();
  sessions.setExperimentalMode(true);
  await sessions.configure(1, { harness: 'codex', model: 'gpt', reasoning: 'high' });
  const main = sessions.get(1);
  for (const scenario of ['commentary', 'без фазы', 'NO_REPLY', 'interrupt', 'interrupted', 'failed', 'MCP']) {
    main.send('вопрос');
    const call = calls.at(-1)!;
    call.start();
    if (scenario === 'MCP') main.replyToUser('Отправлено');
    const phase = scenario === 'без фазы' ? undefined : scenario === 'commentary' ? scenario : 'final_answer';
    call.options.onEvent(codexMessage(scenario, phase));
    if (scenario === 'interrupt') main.interrupt();
    if (scenario === 'interrupted' || scenario === 'failed') {
      call.options.onEvent({method:'turn/completed', params:{turn:{status:scenario}}});
    }
    call.end(false);
    await tick();
  }
  expect(published.filter(e => e.type === 'secretary_reply')).toEqual([{type:'secretary_reply', replySource:'tool', text:'Отправлено', cursor:expect.any(Number)}]);
});

test('смена режима во время ответа не разделяет историю и журнал уведомлений', async () => {
  const { db, calls, sessions, published } = setup();
  const main = sessions.get(1);
  expect(sessions.experimentalMode).toBe(false);
  for (let i = 0; i < 16; i++) {
    const experimental = i % 2 === 1;
    main.send('ещё');
    const call = calls[i];
    call.start();
    expect(call.options.experimentalMode).toBe(experimental);
    sessions.setExperimentalMode(!experimental);
    if (experimental) {
      main.replyToUser('Ответ');
      main.replyToUser('Ответ');
    } else {
      expect(() => main.replyToUser('Лишний')).toThrow();
    }
    call.answer('Ответ');
    await tick();
  }
  const last = chatPage(db, 1).messages;
  const history = [...chatPage(db, 1, last[0].cursor).messages, ...last].filter(m => m.kind === 'agent').map(({cursor, text}) => ({cursor, text}));
  expect(history).toHaveLength(16);
  const explicit = history.filter((_,i)=>i%2===1).map(item=>({...item,replySource:'tool'}));
  const expected = history.map((item,i)=>i%2===1 ? {...item,replySource:'tool'} : {...item,confirmed:true});
  expect(published.filter(e => e.type === 'secretary_reply')).toEqual(expected.map(item => ({type:'secretary_reply', ...item})));
  for (const enabled of [false,true]) {
    sessions.setExperimentalMode(enabled);
    const first = replies(db, 0);
    expect([...first.items, ...replies(db, first.through).items]).toEqual(expected);
  }
  for (const {cursor} of explicit) sessions.replySeen(cursor);
  const unread = expected.filter((_,i)=>i%2===0);
  expect(replies(db, 0).items).toEqual(unread);
  sessions.setExperimentalMode(false);
  expect(replies(db, 0).items).toEqual(unread);
});

test('ошибка журнала откатывает ответ MCP, повтор после восстановления сохраняет одну копию', async () => {
  const { db, calls, sessions } = setup();
  sessions.setExperimentalMode(true);
  const main = sessions.get(1);
  main.send('вопрос');
  calls[0].start();
  db.exec("CREATE TRIGGER broken BEFORE INSERT ON secretary_replies BEGIN SELECT RAISE(FAIL,'disk'); END");
  expect(main.replyToUser('Ответ')).toMatchObject({delivered:false});
  expect(chatPage(db, 1).messages.filter(m => m.kind === 'agent')).toEqual([]);
  db.exec('DROP TRIGGER broken');
  expect(main.replyToUser('Ответ').delivered).toBeFalse();
  await Bun.sleep(650);
  calls[0].answer('NO_REPLY');
  await tick();
  expect(chatPage(db, 1).messages.filter(m => m.kind === 'agent')).toHaveLength(1);
  expect(replies(db, 0).items).toEqual([{cursor:expect.any(Number), text:'Ответ',replySource:'tool'}]);
});

test.each(['claude', 'codex'])('смена режима и перезапуск после reply_to_user не создают второй ответ (%s)', async harness => {
  const dir = mkdtempSync(join(tmpdir(), 'reply-mode-'));
  const file = join(dir, 'history.sqlite');
  try {
    const {db, sessions, calls} = setup(openDatabase(file));
    sessions.setExperimentalMode(true);
    const main = sessions.get(1);
    await sessions.configure(1,{harness,model:'example'});
    main.send('проверь');
    calls[0].start();
    main.replyToUser('Готово');
    sessions.setExperimentalMode(false);
    expect(main.context.experimentalMode).toBe(true);
    db.close();

    const next = setup(openDatabase(file));
    next.sessions.resumePending();
    expect(next.calls).toHaveLength(0);
    expect(next.published.filter(e => e.type === 'secretary_reply')).toEqual([]);
    expect(replies(next.db, 0).items).toHaveLength(1);
    expect(chatPage(next.db, 1).messages.filter(m => m.kind === 'agent')).toHaveLength(1);

    next.sessions.get(1).send('проверь ещё раз');
    next.calls[0].start();
    next.calls[0].answer('Готово');
    await tick();
    expect(replies(next.db, 0).items).toHaveLength(2);
    next.db.close();
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('прерванный вызов оставляет в истории границу остановленного хода', async () => {
  const {db, calls, create} = setup();
  const s = await create();
  s.send('test');
  calls[0].start();
  const since = s.runningSince;
  calls[0].options.onEvent({type:'assistant',message:{content:[{type:'tool_use',id:'sensitive',name:'Read'}]}});
  s.interrupt();
  calls[0].end(false);
  await tick();
  const page = chatPage(db, s.id).messages;
  expect(page.at(-1)).toMatchObject({kind:'stepEnd', since});
  expect(JSON.stringify(page)).not.toContain('sensitive');
});

test('сводка Codex доступна в обоих режимах, внутренние обновления не становятся ответом', async () => {
  for (const experimental of [false,true]) {
    const {db,sessions,calls,published} = setup();
    sessions.setExperimentalMode(experimental);
    await sessions.configure(1,{harness:'codex',model:'gpt',reasoning:'low'});
    const main = sessions.get(1);
    main.send('проверка', [], {inputFiles:[],clientMessageId:crypto.randomUUID(),ownerInput:true});
    const call = calls[0];
    call.start();
    call.options.onEvent({method:'item/completed',params:{item:{type:'reasoning',summary:['Checking queue status']}}});
    call.options.onEvent(codexMessage('Проверяю очередь','commentary'));
    call.options.onEvent(codexMessage('Готово','final_answer'));
    call.end(true);
    await tick();
    const rows = chatPage(db,1).messages;
    expect(rows.filter(m=>m.kind==='progress')).toHaveLength(1);
    expect(rows.filter(m=>m.kind==='agent' && m.progress).map(m=>m.text)).toEqual(['Проверяю очередь']);
    expect(chatPage(db,1,undefined,undefined,true).messages.some(m=>m.progress)).toBe(false);
    expect(rows.filter(m=>m.kind==='agent' && m.text==='Готово')).toHaveLength(1);
    expect(published.filter(e=>e.type==='secretary_reply')).toHaveLength(experimental ? 0 : 1);
    db.close();
  }
});

test('previous harness id is not a checkpoint for a new unaccepted request', async () => {
  const first = setup();
  const s = await first.create();
  s.send('old'); first.calls[0].start(); first.calls[0].answer('done'); await tick();
  s.send('new'); first.calls[1].options.onDispatching();
  s.send('later');
  const next = setup(first.db);
  next.sessions.resumePending();
  expect(next.calls.map(c => c.text)).toEqual(['later']);
  expect(history(next.sessions.get(s.id))).toEqual(['user old','delivery_uncertain new']);
});

test.each(['stop','interrupt','result'])('restart during %s must not revive the accepted request', async action => {
  const first = setup();
  const s = await first.create();
  s.send('work'); first.calls[0].start();
  if (action === 'result') first.calls[0].options.onEvent({type:'result',result:'done'});
  else if (action === 'stop') s.stop();
  else s.interrupt();
  const next = setup(first.db);
  expect(unreadCounts(first.db).counts).toEqual({});
  next.sessions.resumePending();
  expect(next.calls).toHaveLength(0);
});

test('restart before dispatch of recovery keeps exactly one continuation', async () => {
  const first = setup();
  const s = await first.create();
  s.send('work'); first.calls[0].start();
  const second = setup(first.db);
  second.sessions.resumePending();
  const third = setup(first.db);
  third.sessions.resumePending();
  expect(third.calls[0].text).toBe(second.calls[0].text);
});

test('removed worker checkout pauses once and never falls back to the parent folder', async () => {
  const {create, calls, db} = setup();
  const worker = await create({branch:'secretary/worker-removed',folder:'/tmp/removed-worker-checkout'});
  worker.send('review');
  await tick();
  expect(calls).toHaveLength(0);
  expect(worker.info.status).toBe('interrupted');
  expect(worker.events().some(e => e.message === 'Error: SESSION_WORKTREE_MISSING')).toBe(true);
  const next = setup(db);
  next.sessions.resumePending();
  const restored = next.sessions.get(worker.id);
  expect(restored.queue.list().map(m => m.text)).toEqual(['review']);
  expect(statuses(restored)).toEqual(['running','interrupted']);
});

test('temporary launch failure before dispatch retries once and stop cancels the timer', async () => {
  const {create, calls} = setup();
  const active = await create(), stopped = await create();
  for (const session of [active,stopped]) {
    session.send('review '+session.id);
    calls.at(-1)!.fail(new Error('EAI_AGAIN'));
    await tick();
  }
  expect(active.queue.list()[0].retrying).toBe(true);
  stopped.stop();
  await Bun.sleep(2200);
  expect(calls.map(c=>c.text)).toEqual(['review '+active.id,'review '+stopped.id,'review '+active.id]);
  calls[2].start(); calls[2].answer('ok'); await tick();
  expect(history(active)).toEqual(['user review '+active.id]);
});

test('a continuation cannot become an unbounded chain after repeated crashes', async () => {
  const a = setup();
  const worker = await a.create();
  worker.send('review'); a.calls[0].start();
  const b = setup(a.db);
  b.sessions.resumePending();
  b.calls[0].start();
  const c = setup(a.db);
  c.sessions.resumePending();
  expect(c.calls).toHaveLength(0);
});

test('exhausted retry budget survives restart, manual delivery still works', async () => {
  const first = setup();
  const s = await first.create();
  s.send('one'); s.send('two');
  const id = s.queue.list()[0].id;
  first.db.run('UPDATE pending_messages SET launch_failures=2 WHERE id=?',[id]);
  first.calls[0].fail(new Error('EAI_AGAIN')); await tick();
  const next = setup(first.db);
  next.sessions.resumePending();
  expect(next.calls).toHaveLength(0);
  const worker = next.sessions.get(s.id);
  worker.sendQueued(id);
  next.calls[0].start(); next.calls[0].answer('ok'); await tick();
  expect(next.calls.map(c=>c.text)).toEqual(['one','two']);
});

test('новая работа и расписание не обходят лимит автоматических повторов', async () => {
  const {create, calls, db} = setup();
  const worker = await create();
  worker.send('первая');
  const id = worker.queue.list()[0].id;
  db.run('UPDATE pending_messages SET launch_failures=2 WHERE id=?',[id]);
  calls[0].fail(new Error('EAI_AGAIN')); await tick();
  worker.send('вторая');
  worker.enqueueScheduled('напоминание', () => {});
  expect(calls).toHaveLength(1);
  worker.sendQueued(worker.queue.list()[1].id);
  expect(calls[1].text).toBe('вторая');
  calls[1].start(); calls[1].answer('готово'); await tick();
  expect(calls).toHaveLength(2);
  expect(worker.info.status).toBe('interrupted');
  worker.sendQueued(id);
  expect(calls[2].text).toBe('первая');
});

test('приостановленное срочное сообщение не блокирует steer при ручном запуске соседнего сообщения', async () => {
  const first = setup();
  const worker = await first.create();
  worker.send('A');
  first.calls[0].start();
  const urgent = worker.sendDelegated('U', 'interrupt');
  const next = worker.sendDelegated('B', 'follow_up');
  first.calls[0].end(false);
  await tick();
  expect(first.calls[1].text).toBe('U');
  first.calls[1].fail(new Error('SESSION_WORKTREE_MISSING'));
  await tick();

  const restored = setup(Database.deserialize(first.db.serialize()));
  restored.sessions.resumePending();
  const session = restored.sessions.get(worker.id);
  session.sendQueued(next.queueId);
  const [call] = restored.calls;
  expect(call.text).toBe('B');
  call.start();
  const seen: string[] = [];
  call.options.onSteer!(async (text, dispatch) => {
    dispatch();
    seen.push(text);
    return 'accepted';
  });
  const note = session.sendDelegated('C', 'steer');
  await tick();
  expect(seen).toEqual(['C']);
  expect(session.deliveryStatus(note.queueId)).toBe('accepted');
  call.answer('готово');
  await tick();
  expect(restored.calls).toHaveLength(1);
  expect(session.queue.list().map(item => item.id)).toEqual([urgent.queueId]);
});

test('после перезапуска ручной повтор соседа не возобновляет исчерпанное срочное сообщение', async () => {
  const first = setup();
  const worker = await first.create();
  worker.send('ход');
  first.calls[0].start();
  worker.send('срочное', undefined, { immediate: true });
  worker.send('сосед');
  first.calls[0].end(false); await tick();
  const [urgent, neighbor] = worker.queue.list();
  first.db.run('UPDATE pending_messages SET launch_failures=2 WHERE id=?', [urgent.id]);
  first.calls[1].fail(new Error('EAI_AGAIN')); await tick();

  const next = setup(first.db);
  next.sessions.resumePending();
  expect(next.calls).toHaveLength(0);
  const restored = next.sessions.get(worker.id);
  restored.sendQueued(neighbor.id);
  expect(next.calls[0].text).toBe('сосед');
  next.calls[0].start(); next.calls[0].answer('готово'); await tick();
  expect(next.calls).toHaveLength(1);
  expect(restored.queue.list().map(item => item.id)).toEqual([urgent.id]);
});

test('смешанная срочная группа ждёт 10 секунд, в том числе после перезапуска', async () => {
  const first = setup();
  const worker = await first.create();
  worker.send('ход'); first.calls[0].start();
  worker.send('длинное', undefined, { immediate: true });
  worker.send('короткое', undefined, { immediate: true });
  first.calls[0].end(false); await tick();
  const [long, short] = worker.queue.list();
  first.db.run('UPDATE pending_messages SET launch_failures=1 WHERE id=?', [long.id]);
  const earliest = Date.now() + 10000;
  first.calls[1].fail(new Error('EAI_AGAIN')); await tick();
  const snapshot = first.db.serialize();

  function restart(db = Database.deserialize(snapshot)) {
    const run = setup(db);
    run.sessions.resumePending();
    expect(run.calls).toHaveLength(0);
    return { calls: run.calls, session: run.sessions.get(worker.id) };
  }
  const legacyDb = Database.deserialize(snapshot);
  legacyDb.run("UPDATE pending_messages SET images=json_remove(images, '$.retryAt')");
  const legacy = restart(legacyDb);
  await Bun.sleep(2200);
  expect(first.calls).toHaveLength(2);
  expect(legacy.calls).toHaveLength(0);

  const restored = restart();
  const added = restart();
  added.session.send('новое', undefined, { immediate: true });
  added.session.enqueueScheduled('позже', () => {});
  const stopped = restart();
  stopped.session.stop();
  const cancelled = restart();
  cancelled.session.queue.cancel(short.id, []);
  const manual = restart();
  manual.session.sendQueued(short.id);
  expect(manual.calls).toHaveLength(0);
  expect(added.calls).toHaveLength(0);

  await Bun.sleep(earliest - Date.now() + 400);
  expect(stopped.calls).toHaveLength(0);
  expect(stopped.session.queue.length).toBe(0);
  for (const [calls, text] of [
    [first.calls.slice(2), 'длинное\n\nкороткое'],
    [legacy.calls, 'длинное\n\nкороткое'],
    [restored.calls, 'длинное\n\nкороткое'],
    [added.calls, 'длинное\n\nкороткое\n\nновое'],
    [cancelled.calls, 'длинное'],
    [manual.calls, 'длинное\n\nкороткое'],
  ] as const) {
    expect(calls.map(call => call.text)).toEqual([text]);
    expect(calls[0].startedAt).toBeGreaterThanOrEqual(earliest);
    calls[0].start(); calls[0].answer('готово');
  }
  await tick();
  expect(added.calls[1].text).toBe('позже');
  added.calls[1].start(); added.calls[1].answer('готово'); await tick();
  for (const session of [worker, legacy.session, restored.session, added.session, cancelled.session, manual.session]) {
    expect(session.queue.length).toBe(0);
  }
  expect(history(restored.session)).toEqual(['user ход', 'user длинное', 'user короткое']);
}, 15000);

test.each(['таймер', 'перезапуск'])('автоповтор срочной группы выбирает только второе сообщение (%s)', async source => {
  const first = setup();
  const worker = await first.create();
  worker.send('ход'); first.calls[0].start();
  worker.send('первое', undefined, { immediate: true });
  worker.send('второе', undefined, { immediate: true });
  first.calls[0].end(false); await tick();
  const [a, b] = worker.queue.list();
  first.db.run('UPDATE pending_messages SET launch_failures=2 WHERE id=?', [a.id]);
  first.calls[1].fail(new Error('EAI_AGAIN')); await tick();
  expect(worker.queue.list().filter(item => item.retrying).map(item => item.id)).toEqual([b.id]);

  const run = source === 'перезапуск' ? setup(Database.deserialize(first.db.serialize())) : first;
  if (run !== first) {
    worker.stop();
    run.sessions.resumePending();
    expect(run.calls).toHaveLength(0);
  }
  await Bun.sleep(2200);
  const active = run.sessions.get(worker.id);
  const retries = run.calls.slice(run === first ? 2 : 0);
  expect(retries.map(call => call.text)).toEqual(['второе']);
  retries[0].start(); retries[0].answer('готово'); await tick();
  run.sessions.resumePending();
  expect(active.queue.list().map(item => item.id)).toEqual([a.id]);
  expect(run.calls.at(-1)).toBe(retries[0]);
  active.sendQueued(a.id);
  expect(run.calls.at(-1)!.text).toBe('первое');
  active.stop();
});

test.each(['постоянный отказ', 'старое сообщение без счётчика'])('сосед остаётся в очереди после автоповтора и рестарта (%s)', async reason => {
  const {create, calls, db} = setup();
  const worker = await create();
  worker.send('ход'); calls[0].start();
  worker.send('отказ', undefined, { immediate: true });
  calls[0].end(false); await tick();
  calls[1].fail(new Error('SESSION_WORKTREE_MISSING')); await tick();
  worker.send('повтор', undefined, { immediate: true });
  calls[2].fail(new Error('EAI_AGAIN')); await tick();
  if (reason === 'старое сообщение без счётчика') {
    db.run('UPDATE pending_messages SET launch_failures=NULL WHERE id=?', [worker.queue.list()[0].id]);
  }
  const next = setup(Database.deserialize(db.serialize()));
  worker.stop();
  next.sessions.resumePending();
  expect(next.calls).toHaveLength(0);
  await Bun.sleep(2200);
  expect(next.calls.map(call => call.text)).toEqual(['повтор']);
  next.calls[0].options.onDispatching();
  const crash = setup(Database.deserialize(next.db.serialize()));
  crash.sessions.resumePending();
  expect(crash.calls).toHaveLength(0);
  expect(history(crash.sessions.get(worker.id))).toContain('delivery_uncertain повтор');
  next.calls[0].options.onAccepted(); next.calls[0].answer('готово'); await tick();
  expect(next.calls).toHaveLength(1);
  const again = setup(next.db);
  again.sessions.resumePending();
  expect(again.calls).toHaveLength(0);
  const restored = again.sessions.get(worker.id);
  restored.sendQueued(restored.queue.list()[0].id);
  expect(again.calls.map(call => call.text)).toEqual(['отказ']);
});

test('срочная группа сохраняет отдельный бюджет повторов каждого сообщения', async () => {
  const {create, calls, db} = setup();
  const worker = await create();
  worker.send('ход'); calls[0].start();
  worker.send('первое', undefined, { immediate: true });
  worker.send('второе', undefined, { immediate: true });
  calls[0].end(false); await tick();
  const [a,b] = worker.queue.list();
  db.run('UPDATE pending_messages SET launch_failures=2 WHERE id=?',[a.id]);
  calls[1].fail(new Error('EAI_AGAIN')); await tick();
  expect(worker.queue.list().filter(item => item.retrying).map(item => item.id)).toEqual([b.id]);
  worker.sendQueued(b.id);
  expect(calls).toHaveLength(2);
  await Bun.sleep(2200);
  expect(calls[2].text).toBe('второе');
  worker.stop();
});

test('приостановленное продолжение можно повторить вручную после возврата папки', async () => {
  const first = setup();
  const worker = await first.create();
  worker.send('проверить');
  first.calls[0].start();
  const second = setup(first.db);
  second.sessions.resumePending();
  second.calls[0].fail(new Error('SESSION_WORKTREE_MISSING')); await tick();
  const third = setup(first.db);
  third.sessions.resumePending();
  const restored = third.sessions.get(worker.id);
  const [item] = restored.queue.list();
  expect(item?.text).toBe('Продолжить прерванную работу');
  expect(third.calls).toHaveLength(0);
  restored.sendQueued(item.id);
  expect(third.calls[0].text).toContain('Secretary перезапустился');
  third.calls[0].start(); third.calls[0].answer('готово'); await tick();
  expect(restored.queue.list()).toHaveLength(0);
});

test('явный повтор одной срочной задачи не возобновляет соседнюю с отказом запуска', async () => {
  const {create, calls} = setup();
  const worker = await create();
  worker.send('ход'); calls[0].start();
  worker.send('первая', undefined, { immediate: true });
  worker.send('вторая', undefined, { immediate: true });
  calls[0].end(false); await tick();
  calls[1].fail(new Error('SESSION_WORKTREE_MISSING')); await tick();
  worker.sendQueued(worker.queue.list()[1].id);
  expect(calls[2].text).toBe('вторая');
  calls[2].start(); calls[2].answer('готово'); await tick();
  expect(calls).toHaveLength(3);
  expect(worker.queue.list().map(item=>item.text)).toEqual(['первая']);
});

test.each(['stop', 'interrupt'] as const)('%s: отмена waiting фиксируется до публикации и сигнала', async action => {
  const { db, calls, create } = setup();
  const s = await create();
  s.send('waiting');
  const committed: boolean[] = [];
  s.onEvent(event => {
    if (event.type === 'cancelled') committed.push(!db.inTransaction);
  });
  calls[0].options[action].addEventListener('abort', () => committed.push(!db.inTransaction && !pending(db)));
  s[action]();
  expect(committed).toEqual([true, true]);
  const next = setup(db);
  next.sessions.resumePending();
  expect(next.calls).toHaveLength(0);
  expect(history(next.sessions.get(s.id))).toEqual(['cancelled waiting']);
});

test('stop: ошибка отмены у вложенного Worker откатывает всё дерево до первого сигнала', async () => {
  const { db, sessions, calls, create } = setup();
  const root = await create({ parentId: 1 });
  const worker = await create({ parentId: root.id });
  const nested = await create({ parentId: worker.id });
  root.send('accepted'); calls[0].start();
  root.send('later');
  worker.send('dispatched'); calls[1].options.onDispatching();
  nested.send('waiting');
  db.run(`CREATE TRIGGER crash BEFORE DELETE ON pending_messages WHEN OLD.session_id = ${nested.id}
    BEGIN SELECT RAISE(ABORT, 'crash'); END`);
  expect(() => sessions.stop(root.id)).toThrow('crash');
  expect(calls.some(c => c.options.stop.aborted)).toBe(false);
  expect(pending(db)).toBe(3);
  expect(db.query('SELECT session_id FROM active_turns').all()).toEqual([{ session_id: root.id }]);
  expect(history(root)).toEqual(['user accepted']);
  db.run('DROP TRIGGER crash');

  const idle = await create({ parentId: worker.id });
  const snapshots: Uint8Array[] = [];
  for (const call of calls) call.options.stop.addEventListener('abort', () => {
    if (!db.inTransaction) snapshots.push(db.serialize());
  });
  sessions.stop(root.id);
  expect(snapshots).toHaveLength(3);
  const next = setup(Database.deserialize(snapshots[0]));
  expect(next.sessions.get(idle.id).info.status).toBe('stopped');
  next.sessions.resumePending();
  expect(next.calls).toHaveLength(0);
  expect(history(next.sessions.get(root.id))).toEqual(['user accepted', 'cancelled later']);
  expect(history(next.sessions.get(worker.id))).toEqual(['delivery_uncertain dispatched']);
  expect(history(next.sessions.get(nested.id))).toEqual(['cancelled waiting']);
});

test('OpenCode: после сбоя восстановления сохраняется id для повторной загрузки', () => {
  const { db, sessions, calls } = setup();
  sessions.get(1).send('work'); calls[0].start();
  db.run("UPDATE sessions SET harness = 'opencode' WHERE id = 1");
  db.run("CREATE TRIGGER crash BEFORE INSERT ON pending_messages BEGIN SELECT RAISE(ABORT, 'crash'); END");
  expect(() => setup(db)).toThrow('crash');
  expect(sessions.get(1).info.harness_session_id).toBe('thread-1');
  db.run('DROP TRIGGER crash');
  const next = setup(db);
  expect(next.sessions.get(1).info.harness_session_id).toBeNull();
  expect(pending(db)).toBe(1);
});

test('interrupt до отправки сохраняет следующее сообщение при перезапуске', async () => {
  const { db, create } = setup();
  const s = await create();
  s.send('waiting');
  s.send('later');
  s.interrupt();
  const next = setup(db);
  next.sessions.resumePending();
  expect(next.calls.map(call => call.text)).toEqual(['later']);
  expect(history(next.sessions.get(s.id))).toEqual(['cancelled waiting']);
});

test.each(['events', 'pending_reports'])('сбой записи в %s сохраняет checkpoint и не публикует ответ', async table => {
  const {db, create, calls, published} = setup();
  const child = await create({parentId:1});
  child.send('задача');
  calls[0].start();
  db.run(`CREATE TRIGGER reject_final BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'disk full'); END`);
  expect(() => calls[0].options.onEvent({type:'result', result:'готово'})).toThrow('disk full');
  db.run('DROP TRIGGER reject_final');
  expect(published.some(e => e.result)).toBe(false);
  const next = setup(db);
  next.sessions.resumePending();
  expect(next.calls.map(c => c.text)).toEqual([expect.stringContaining('Продолжи работу')]);
});

test.each(['result','final_answer','turn/completed'])('после %s восстанавливается лишь один отчёт до finish', async kind => {
  const {db, create, calls} = setup();
  const child = await create({parentId:1});
  child.send('задача');
  calls[0].start();
  const emit = calls[0].options.onEvent;
  if (kind === 'result') emit({type:'result', result:'готово'});
  else {
    emit(codexMessage('готово','final_answer'));
    if (kind === 'turn/completed') emit({method:kind, params:{turn:{status:'completed'}}});
  }
  expect(setup(db).calls).toHaveLength(0);
  const next = setup(db);
  next.sessions.resumePending();
  expect(next.calls.map(c => c.text)).toEqual([`[report #${child.id} claude /tmp] готово`]);
  next.calls[0].start();
  next.calls[0].answer('NO_REPLY');
  await tick();
  const again = setup(db);
  again.sessions.resumePending();
  expect(again.calls).toHaveLength(0);
});

test.each(['stop','interrupt','NO_REPLY','failed','error'])('после перезапуска нет отчёта для %s', async kind => {
  const {db, create, calls} = setup();
  const child = await create({parentId:1});
  child.send('задача');
  calls[0].start();
  const emit = calls[0].options.onEvent;
  if (kind === 'error') emit({type:'result', result:'raw', is_error:true});
  else emit(codexMessage(kind,'final_answer'));
  if (kind === 'failed') emit({method:'turn/completed',params:{turn:{status:'failed'}}});
  if (kind === 'stop') child.stop();
  if (kind === 'interrupt') child.interrupt();
  const next = setup(db);
  next.sessions.resumePending();
  expect(next.calls).toHaveLength(0);
});

test('сбой подтверждения отчёта откатывает постановку в очередь родителя', async () => {
  const {db, create, calls} = setup();
  const child = await create({parentId:1});
  child.send('задача');
  calls[0].start();
  calls[0].options.onEvent({type:'result', result:'готово'});
  db.run("CREATE TRIGGER reject_ack BEFORE DELETE ON pending_reports BEGIN SELECT RAISE(ABORT,'disk full'); END");
  calls[0].end(true);
  await tick();
  expect(pending(db)).toBe(0);
  db.run('DROP TRIGGER reject_ack');
  const next = setup(db);
  expect(next.calls).toHaveLength(0);
  expect(next.sessions.get(1).queue.list()).toHaveLength(1);
  expect(db.query('SELECT id FROM pending_reports').all()).toHaveLength(0);
  next.sessions.resumePending();
  expect(next.calls.map(c => c.text)).toEqual([`[report #${child.id} claude /tmp] готово`]);
});

test('при публикации ошибки принятого хода уже можно восстановить только безопасный отчёт', async () => {
  const {db, create, calls} = setup();
  const child = await create({parentId:1});
  let restored: string[] = [];
  child.onEvent(event => {
    if (event.type !== 'error') return;
    const copy = new Database(db.serialize());
    const next = setup(copy);
    next.sessions.resumePending();
    restored = next.calls.map(c => c.text);
    copy.close();
  });
  child.send('задача');
  calls[0].start();
  calls[0].fail(new Error('private details'));
  await tick();
  expect(restored).toEqual([expect.stringContaining('Ход упал:')]);
  expect(restored[0]).not.toContain('private details');
});

test.each(['internal','commentary'])('скрытый результат не будит родителя после сбоя (%s)', async kind => {
  const {db, create, calls} = setup();
  const parent = await create();
  const child = await create({parentId:parent.id});
  child.send('задача');
  calls[0].start();
  const emit = calls[0].options.onEvent;
  if (kind === 'commentary') {
    emit(codexMessage('проверяю','commentary'));
    emit({method:'turn/completed', params:{turn:{status:'completed'}}});
  } else emit({type:'result', result:'готово', internalAnswer:kind === 'internal'});
  const next = setup(db);
  next.sessions.resumePending();
  expect(next.calls).toHaveLength(0);
});

test('stop дерева во время повтора продолжения останавливает все процессы', async () => {
  const first = setup();
  const root = await first.create({ parentId: 1 });
  const active = await first.create({ parentId: root.id });
  const paused = await first.create({ parentId: root.id });
  paused.send('продолжить');
  first.calls[0].start();
  const { sessions, calls } = setup(first.db);
  sessions.resumePending();
  calls[0].fail(new Error('EAI_AGAIN'));
  await tick();
  expect(sessions.get(paused.id).queue.list()[0].retrying).toBe(true);
  sessions.get(root.id).send('родитель');
  sessions.get(active.id).send('работа');
  expect(calls).toHaveLength(3);
  sessions.stop(root.id);
  expect(calls.slice(1).every(call => call.options.stop.aborted)).toBe(true);
  expect(sessions.get(paused.id).queue.list()).toEqual([]);
});

test('новая реплика не разрешает запуск старой прерванной очереди без счётчика', async () => {
  const first = setup();
  const child = await first.create();
  child.queue.add('старое', [], false);
  first.db.run("UPDATE sessions SET status='interrupted' WHERE id=?", [child.id]);
  first.db.run('UPDATE pending_messages SET launch_failures=NULL');
  const next = setup(first.db);
  next.sessions.resumePending();
  const restored = next.sessions.get(child.id);
  restored.send('новое');
  expect(next.calls).toHaveLength(0);
  restored.sendQueued(restored.queue.list()[0].id);
  expect(next.calls[0].text).toBe('старое');
});

test('stop после сбоя доставки отчёта не пробуждает родителя при рестарте', async () => {
  const {db, sessions, create, calls} = setup();
  const parent = await create({parentId:1});
  const child = await create({parentId:parent.id});
  child.send('задача');
  calls[0].start();
  db.run("CREATE TRIGGER reject_ack BEFORE DELETE ON pending_reports BEGIN SELECT RAISE(ABORT,'disk full'); END");
  calls[0].answer('готово');
  await tick();
  db.run('DROP TRIGGER reject_ack');
  expect(db.query('SELECT id FROM pending_reports').all()).toHaveLength(1);
  sessions.stop(parent.id);
  const next = setup(db);
  next.sessions.resumePending();
  expect(next.calls).toHaveLength(0);
});

test.each(['child', 'parent'])('видимость треда не влияет на доставку отчёта после сбоя (%s)', async kind => {
  const {db, create, calls} = setup();
  const parent = await create();
  const child = await create({parentId:parent.id});
  child.send('задача');
  calls[0].start();
  calls[0].options.onEvent({type:'result', result:'готово'});
  (kind === 'child' ? child : parent).setHidden(true);
  const next = setup(db);
  next.sessions.resumePending();
  expect(next.calls.map(c => c.text)).toEqual([`[report #${child.id} claude /tmp] готово`]);
});

test('завершённый звонок без речи сохраняет место для поздней реплики', () => {
  const {db,sessions} = setup();
  const live: any[] = [];
  const voice = new VoiceCalls(db, (event:any) => live.push(event.message));
  const cmd = {id:1,callId:crypto.randomUUID()};
  const socket = () => {};
  voice.start(cmd, socket);
  voice.end({...cmd,durationMs:12000}, socket);
  expect(live[1]).toMatchObject({hasTurns:false});
  expect(chatPage(db,1).messages).toEqual([live[1]]);
  sessions.get(1).emit({type:'result',result:'поздний ответ',callId:cmd.callId});
  expect(chatPage(db,1).messages).toEqual([{...live[1],hasTurns:true}]);
  expect(voice.transcript(cmd).messages).toEqual([{role:'assistant',text:'поздний ответ'}]);
});

test('синхронизация проверяет поздний ответ за пределами последней страницы без выдачи текста', () => {
  const {db,sessions} = setup();
  const voice = new VoiceCalls(db, () => {});
  const cmd = {id:1,callId:crypto.randomUUID()};
  const socket = () => {};
  voice.start(cmd, socket);
  voice.end({...cmd,durationMs:6000},socket);
  const session = sessions.get(1);
  for (let i=0; i<21; i++) session.emit({type:'result',result:String(i)});
  session.emit({type:'result',result:'поздно',callId:cmd.callId});
  const page = chatPage(db,1,undefined,[cmd.callId]);
  expect(page.messages).toHaveLength(20);
  expect(page.messages.some(m => m.kind === 'call')).toBe(false);
  expect(page.refreshedCalls).toEqual([{callId:cmd.callId,durationMs:6000,hasTurns:true}]);
  expect(chatPage(db,2,undefined,[cmd.callId]).refreshedCalls).toBeUndefined();
});

test('раннее прочтение Specialist не затрагивает соседний ответ и журнал Android', async () => {
  const {db, sessions, calls, create, published} = setup();
  const thread = await create();
  const host = replyHello(db).replyHost;
  for (const text of ['один', 'два']) {
    thread.send(text);
    const call = calls.at(-1)!;
    call.start();
    call.options.onEvent({type:'result', result:'готово'});
    const cursor = chatPage(db, thread.id).messages.at(-1)!.cursor;
    expect(() => sessions.replySeen(cursor)).toThrow();
    expect(() => sessions.replySeen(cursor, thread.id, 'чужой')).toThrow();
    if (text === 'два') sessions.replySeen(cursor, thread.id, host);
    call.end(true);
    await tick();
  }
  expect(unreadCounts(db).counts).toEqual({[thread.id]:1});
  expect(replies(db, 0)).toEqual({items:[], through:0, hasMore:false});
  expect(published.some(event => event.type === 'secretary_reply')).toBe(false);
  sessions.delete(thread.id);
  expect(unreadCounts(db).counts).toEqual({});
});

test.each([true, false])('голосовой ход не создаёт непрочитанный ответ, звонок %s', async call => {
  const {sessions, calls, db, published} = setup();
  sessions.setExperimentalMode(true);
  sessions.get(1).send('вопрос', undefined, { voice: true, speechTarget: () => {}, callId: call ? 'call' : undefined });
  calls[0].start();
  calls[0].answer('ответ');
  await tick();
  expect(replies(db, 0).items).toEqual([]);
  expect(published.some(event => event.type === 'secretary_reply')).toBe(false);
  expect(published.some(event => event.type === 'speech_event')).toBe(true);
});

test('ранняя квитанция подтверждается только после записи успешного хода', async () => {
  const {db, calls, sessions} = setup();
  for (const completed of [false, true]) {
    sessions.get(1).send('вопрос');
    const call = calls.at(-1)!;
    call.start();
    call.options.onEvent({type:'result', result:'ответ'});
    const cursor = chatPage(db, 1).messages.at(-1)!.cursor;
    const receipt = sessions.replySeen(cursor);
    call.end(completed);
    expect(await receipt).toBe(completed);
    expect(replyHello(db).replyCursor).toBe(completed ? cursor : 0);
    expect(unreadCounts(db).counts).toEqual({});
  }
});

test('миграция сохраняет квитанции Android и не переносит архив Specialist в счётчики', () => {
  const dir = mkdtempSync(join(tmpdir(), 'read-migration-'));
  const path = join(dir, 'history.sqlite');
  try {
    const old = new Database(path);
    old.exec('CREATE TABLE events (session_id INTEGER, json TEXT, time TEXT)');
    old.exec('CREATE TABLE secretary_replies (cursor INTEGER PRIMARY KEY, seen INTEGER NOT NULL)');
    for (const id of [1,1,2]) {
      old.query('INSERT INTO events VALUES (?, ?, ?)').run(id, JSON.stringify({type:'result', result:'архив'}), new Date().toISOString());
    }
    old.query('INSERT INTO events VALUES (1, ?, ?)').run(JSON.stringify({type:'result', result:'озвучено', callId:'old-call'}), new Date().toISOString());
    old.exec('INSERT INTO secretary_replies VALUES (1,0),(2,1),(4,0)');
    old.close();
    const db = openDatabase(path);
    expect(unreadCounts(db).counts).toEqual({1:1});
    expect(replies(db, 0)).toEqual({items:[{cursor:1, text:'архив'}], through:4, hasMore:false});
    expect(db.query('SELECT text FROM call_turns WHERE event_id=4').get()).toEqual({text:'озвучено'});
    expect(db.query("SELECT seen FROM secretary_replies WHERE cursor=4").get()).toEqual({seen:0});
    db.close();
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('очередь и отмена различают старый отчёт и тот же текст Owner', () => {
  const { sessions, published } = setup();
  const queue = sessions.get(1).queue;
  const text = '[report #7 codex /tmp/demo folder] первая\nвторая';
  const report = { id:7, harness:'codex', folder:'/tmp/demo folder' };
  const expected = { report, text, reportText:'первая\nвторая' };
  const legacy = queue.add(text, [], false);
  const owner = queue.add(text, [], false, false, undefined, [], {clientMessageId:crypto.randomUUID()});
  const [a, b] = queue.list();
  expect(a).toMatchObject(expected);
  expect(b.text).toBe(text);
  expect(b.report).toBeUndefined();
  expect(legacy.text).toBe(text);
  expect(chatMessage({type:'user', message:{content:text}})).toMatchObject({kind:'report', report, text:expected.reportText});
  queue.cancel(legacy.id, []);
  queue.cancel(owner.id, []);
  const [first, second] = published.filter(e => e.type === 'cancelled').map(e => chatMessage(e));
  expect(first).toMatchObject({kind:'cancelled', byOwner:true, queueId:legacy.id, ...expected});
  expect(second).toEqual({kind:'cancelled', byOwner:true, text, images:[], clientMessageId:owner.clientMessageId});
  expect(chatMessage({type:'cancelled', text:'[report #7 codex] текст'})).not.toHaveProperty('report');
});

for (const personal of [false,true]) test('steer: совместимые события до финала поручения, личный ввод='+personal,async()=>{
  const {sessions,create,calls}=setup();
  const s=await create();
  const task=(text:string,mode:'follow_up'|'steer',clientMessageId=crypto.randomUUID())=>
    sessions.sendToSpecialist(s.id,text,{mode,clientMessageId,delegated:true});
  task('LONG','follow_up');
  calls[0].start();
  const seen:string[]=[];
  calls[0].options.onSteer!(async(text,dispatch)=>{dispatch();seen.push(text);return 'accepted';});
  const ownerId=crypto.randomUUID();
  const owner=()=>s.send('PRIVATE', [], { inputFiles: [], clientMessageId: ownerId, ownerInput: {steer:true} });
  if (personal) owner();
  const next=task('NEXT','follow_up');
  const reports=Array.from({length:12},(_,i)=>s.enqueueReport('R'+i));
  const key=crypto.randomUUID();
  const note=task('S','steer',key);
  await tick();
  expect(seen).toEqual(['S',reports.map(m=>m.text).join('\n\n')]);
  expect(task('S','steer',key)).toMatchObject({queueId:note.queueId,delivery:'accepted'});
  expect(reports.every(m=>s.deliveryStatus(m.id)==='accepted')).toBe(true);
  expect(s.deliveryStatus(next.queueId!)).toBe('queued');
  if (personal) {
    owner();
    expect(s.clientReceipt(ownerId).delivery).toBe('queued');
  }
  expect(calls).toHaveLength(1);
  expect(calls[0].options.interrupt.aborted).toBe(false);
  calls[0].answer('NO_REPLY'); await tick();
  const starts=()=>calls.filter(c=>['PRIVATE','NEXT'].includes(c.text));
  if (personal) {
    const [direct]=starts();
    expect(direct.text).toBe('PRIVATE');
    expect(direct.options.resumeId).toBeNull();
    direct.start(); direct.answer('NO_REPLY'); await tick();
    expect(s.clientReceipt(ownerId).delivery).toBe('accepted');
  }
  expect(starts().map(c=>c.text)).toEqual(personal?['PRIVATE','NEXT']:['NEXT']);
  const last=starts().at(-1)!;
  last.start();last.answer('NO_REPLY');await tick();
  expect(s.queue.length).toBe(0);
  expect(seen).toHaveLength(2);
  expect(s.events().filter(e=>e.type==='user' && e.clientMessageId===ownerId)).toHaveLength(personal?1:0);
});

test('steer: канал возвращается в том же ходе, 13 квитанций до финала без повтора', async () => {
  const {sessions,calls,db}=setup();
  const s=sessions.get(1);
  s.send('LONG'); calls[0].start();
  const {onSteer,interrupt}=calls[0].options;
  const seen:string[]=[];
  onSteer!(async text=>{seen.push('old '+text); return 'rejected';});
  const next=s.sendDelegated('next','follow_up');
  const reports=Array.from({length:12},(_,i)=>s.enqueueReport('R'+i));
  // Lose readiness after pump scheduled a send, before dispatch.
  onSteer!(null);
  const key=crypto.randomUUID();
  const note=s.sendDelegated('S','steer',key);
  await tick();
  expect(seen).toEqual([]);
  expect(s.deliveryStatus(note.queueId)).toBe('queued');
  const ack=Promise.withResolvers<'accepted'>();
  onSteer!(async (text,dispatch)=>{
    dispatch(); seen.push(text);
    return text==='S' ? ack.promise : 'accepted';
  });
  await tick();
  expect(s.sendDelegated('S','steer',key)).toEqual({...note,delivery:'dispatching'});
  onSteer!(null);
  onSteer!(async (text,dispatch)=>{dispatch();seen.push(text);return 'accepted';});
  ack.resolve('accepted'); await tick();
  expect(seen).toEqual(['S',reports.map(m=>m.text).join('\n\n')]);
  for (const item of reports) expect(s.deliveryStatus(item.id)).toBe('accepted');
  expect(s.sendDelegated('S','steer',key)).toEqual({...note,delivery:'accepted'});
  expect(s.deliveryStatus(next.queueId)).toBe('queued');
  expect(interrupt.aborted).toBe(false);
  expect(calls).toHaveLength(1);
  calls[0].answer('done'); await tick();
  expect(calls[1].text).toBe('next');
  calls[1].start(); calls[1].answer('done'); await tick();
  const restored=setup(Database.deserialize(db.serialize()));
  expect(restored.sessions.get(1).sendDelegated('S','steer',key)).toEqual({...note,delivery:'accepted'});
  expect(restored.calls).toHaveLength(0);
});

test('steer: повторная готовность после финального события не открывает завершённый ход',async()=>{
  const {sessions,calls}=setup();
  const s=sessions.get(1);
  s.send('LONG'); calls[0].start();
  const {onSteer,onEvent}=calls[0].options;
  onEvent({type:'result',result:'done'});
  const note=s.sendDelegated('S','steer');
  let sent=false;
  onSteer!(async (_,dispatch)=>{sent=true;dispatch();return 'accepted';});
  await tick();
  expect(sent).toBe(false);
  expect(s.deliveryStatus(note.queueId)).toBe('queued');
  calls[0].end(true); await tick();
  expect(calls[1].text).toBe('S');
  calls[1].start();calls[1].answer('done');await tick();
});

test('steer: долгий ход получает отчёт и уточнение без прерывания, follow_up ждёт', async () => {
  const {sessions, calls, create, published, db} = setup();
  const parent = sessions.get(1);
  const child = await create({parentId:1});
  parent.send('долгая команда');
  calls[0].start();
  const seen:string[] = [];
  const ack = Promise.withResolvers<'accepted'>();
  calls[0].options.onSteer!(async (text, dispatch) => {
    dispatch();
    seen.push(text);
    return ack.promise;
  });
  const next = parent.sendDelegated('новое задание', 'follow_up');
  child.send('анализ'); calls[1].start(); calls[1].answer('вывод');
  await tick();
  const report = parent.queue.list().find(item => item.report)!;
  expect(report.report?.id).toBe(child.id);
  expect(report.mode).toBe('steer');
  expect(parent.deliveryStatus(report.id)).toBe('dispatching');
  const id = crypto.randomUUID();
  const note = parent.sendDelegated('уточнение', 'steer', id);
  expect(note.delivery).toBe('queued');
  ack.resolve('accepted'); await tick();
  expect(parent.sendDelegated('уточнение', 'steer', id)).toEqual({...note, delivery:'accepted'});
  expect(seen).toEqual([reportText(child.info,'вывод'),'уточнение']);
  expect(calls[0].options.interrupt.aborted).toBe(false);
  expect(calls).toHaveLength(2);
  expect(parent.deliveryStatus(next.queueId)).toBe('queued');
  expect(chatPage(db,1).messages.filter(m=>m.kind==='report')).toMatchObject([{queueId:report.id}]);
  expect(published.some(e=>e.type==='speech_start')).toBe(false);
  calls[0].answer('готово'); await tick();
  expect(calls[2].text).toBe('новое задание');
});

for (const fallback of ['unsupported','rejected','before dispatch']) {
  test('steer: ближайший свободный ход без отмены — '+fallback, async () => {
    const {calls,create}=setup();
    const s=await create();
    s.send('первый'); calls[0].start();
    if (fallback !== 'unsupported') calls[0].options.onSteer!(async (_, dispatch) => {
      if (fallback === 'before dispatch') throw new Error('закрыт');
      dispatch();
      return 'rejected';
    });
    s.sendDelegated('после','follow_up');
    const {queueId}=s.sendDelegated('сначала','steer');
    await tick();
    expect(s.deliveryStatus(queueId)).toBe('queued');
    expect(calls[0].options.interrupt.aborted).toBe(false);
    calls[0].answer('готово');await tick();
    expect(calls[1].text).toBe('сначала');
    calls[1].start();calls[1].answer('учтено');await tick();
    expect(calls[2].text).toBe('после');
    expect(s.deliveryStatus(queueId)).toBe('accepted');
  });
}

test('steer: обрыв между передачей и ACK не повторяет уточнение после перезапуска', async () => {
  const {calls,create,db}=setup();
  const s=await create();
  s.send('первый'); calls[0].start();
  const response=Promise.withResolvers<'accepted'>();
  calls[0].options.onSteer!(async (_,dispatch)=>{dispatch();return response.promise;});
  const key=crypto.randomUUID();
  const {queueId}=s.sendDelegated('проверить','steer',key);
  await tick();
  const next=setup(new Database(db.serialize()));
  const restored=next.sessions.get(s.id);
  expect(restored.sendDelegated('проверить','steer',key).delivery).toBe('uncertain');
  expect(restored.queue.list().some(item=>item.id===queueId)).toBe(false);
  s.stop();response.resolve('accepted');await tick();
  expect(s.deliveryStatus(queueId)).toBe('uncertain');
});

test('запоздалый ручной повтор поручения не прерывает новый активный ход', async () => {
  const {create,calls} = setup();
  const s = await create();
  s.send('новый ход');
  calls[0].start();
  const later = s.sendDelegated('позже', 'follow_up');
  const {queueId} = s.sendDelegated('поправка', 'steer');
  const pending = s.queue.list();
  s.sendQueued(later.queueId);
  s.sendQueued(queueId);
  expect(s.queue.list()).toEqual(pending);
  expect(calls[0].options.interrupt.aborted).toBe(false);
  expect(s.deliveryStatus(queueId)).toBe('queued');
});

test.each(['таймер', 'перезапуск'])('steer не вытесняет ещё не запущенный ход при EAGAIN (%s)', async source => {
  const first = setup();
  const session = await first.create();
  session.send('исходное задание');
  session.sendDelegated('позже', 'follow_up');
  session.sendDelegated('уточнение', 'steer');
  first.calls[0].fail(new Error('EAGAIN'));
  await tick();
  const run = source === 'таймер' ? first : setup(Database.deserialize(first.db.serialize()));
  if (run !== first) {
    session.stop();
    run.sessions.resumePending();
    expect(run.calls).toHaveLength(0);
  }
  await Bun.sleep(2200);
  const offset = run === first ? 1 : 0;
  for (const [index, text] of ['исходное задание', 'уточнение', 'позже'].entries()) {
    const call = run.calls[offset + index];
    expect(call?.text).toBe(text);
    call.start();
    call.answer('готово');
    await tick();
  }
  expect(run.sessions.get(session.id).queue.length).toBe(0);
});

test('steer не отправляется повторно после сбоя записи обеих квитанций', async () => {
  const { db, calls, create } = setup();
  const session = await create();
  session.send('начало');
  calls[0].start();
  const seen: string[] = [];
  calls[0].options.onSteer!(async (text, dispatch) => {
    dispatch();
    seen.push(text);
    return 'accepted';
  });
  const key = crypto.randomUUID();
  const { queueId } = session.sendDelegated('поправка', 'steer', key);
  db.run(`CREATE TRIGGER reject_receipt BEFORE DELETE ON pending_messages
    WHEN OLD.id = ${queueId} BEGIN SELECT RAISE(ABORT,'disk full'); END`);
  await tick();
  db.run('DROP TRIGGER reject_receipt');
  calls[0].answer('готово');
  await tick();
  session.send('следующее');
  expect(seen).toEqual(['поправка']);
  expect(calls.map(call => call.text)).toEqual(['начало', 'следующее']);
  expect(session.sendDelegated('поправка', 'steer', key).delivery).toBe('uncertain');
  expect(() => session.sendQueued(queueId)).toThrow();
  calls[1].start();
  calls[1].answer('готово');
  await tick();
  expect(session.info.status).toBe('idle');
  expect(session.queue.list()).toMatchObject([{id:queueId, uncertain:true}]);
  const compact = session.compact();
  expect(calls[2].options.compact).toBe(true);
  calls[2].start();
  calls[2].end(true);
  await compact;
  expect(session.info.status).toBe('idle');
  expect(session.deliveryStatus(queueId)).toBe('uncertain');
  const restored = setup(Database.deserialize(db.serialize()));
  restored.sessions.resumePending();
  expect(restored.calls).toHaveLength(0);
  expect(restored.sessions.get(session.id).deliveryStatus(queueId)).toBe('uncertain');
});

test('старый клиент получает заголовок, новый — тело без потери вложенного отчёта', () => {
  const { sessions, db } = setup();
  const queue = sessions.get(1).queue;
  const report = {id:7, harness:'codex', folder:'/tmp'};
  for (const answer of ['[report #8 codex /nested] ответ', '']) {
    const text = reportText(report, answer);
    const item = queue.add(text, [], false);
    const [queued] = queue.list();
    expect(queued).toMatchObject({text, report, reportText:answer});
    if (answer) expect(new VoiceContext(db).latestReport([queued])).toBe('Отчёт #7: ' + answer);
    for (const type of ['cancelled', 'delivery_uncertain']) {
      const message = chatMessage({type, queueId:item.id, text});
      expect(message).toMatchObject({text, report, reportText:answer, queueId:item.id});
      expect(chatMessage({type:'user', message:{content:message?.text}})).toEqual({kind:'report', report, text:answer});
    }
    queue.cancel(item.id, []);
  }
  for (const text of ['', null, undefined]) {
    expect(chatMessage({type:'cancelled', text})).toBeNull();
    expect(chatMessage({type:'user', message:{content:text}})).toBeNull();
  }
});

test('повтор уточнения не обходит задержку и доступен после остановки отправки', async () => {
  const {create, calls} = setup();
  const s = await create();
  const {queueId} = s.sendDelegated('поправка', 'steer');
  calls[0].fail(new Error('EAGAIN'));
  await tick();
  s.sendQueued(queueId);
  expect(calls).toHaveLength(1);
  expect(s.queue.list()[0]).toMatchObject({retrying:true, urgent:false});
  await Bun.sleep(2200);
  calls[1].fail(new Error('SESSION_WORKTREE_MISSING'));
  await tick();
  expect(s.info.status).toBe('interrupted');
  s.sendQueued(queueId);
  expect(calls[2].text).toBe('поправка');
  calls[2].start();
  calls[2].answer('готово');
  await tick();
  expect(s.deliveryStatus(queueId)).toBe('accepted');
  expect(history(s)).toEqual(['user поправка']);
});
for (const kind of ['user', 'cancelled', 'uncertain']) {
  test(`текст Owner без clientMessageId остаётся обычным после перезапуска: ${kind}`, () => {
    const {db, sessions} = setup();
    const text = '[report #7 codex /tmp] ответ';
    const voice = new VoiceContext(db);
    const original = sessions.get(1);
    original.send(text);
    const restored = setup(db);
    const session = restored.sessions.get(1);
    for (const queue of [original.queue.list(), session.queue.list()]) {
      expect(queue).toMatchObject([{text}]);
      expect(queue[0].clientMessageId).toBeUndefined();
      expect(queue[0].report).toBeUndefined();
      expect(voice.latestReport(queue)).toBe('');
    }
    restored.sessions.resumePending();
    const [call] = restored.calls;
    expect(call.text).toBe(text);
    if (kind === 'cancelled') session.interrupt();
    if (kind === 'user') call.start();
    if (kind === 'uncertain') {
      call.options.onDispatching();
      setup(db);
    }
    const message = chatPage(db, 1).messages.at(-1);
    expect(message).toMatchObject({kind, text});
    expect(message).not.toHaveProperty('report');
    expect(message).not.toHaveProperty('clientMessageId');
    expect(voice.latestReport()).toBe('');
    if (kind === 'user') expect(voice.context()).toContain('Владелец: ' + text);
  });
}

test.each(['codex','claude'])('голосовая квитанция ждёт завершения %s и учитывает ошибку терминального события', async harness => {
  const {db,create,calls} = setup();
  const s = await create({harness,parentId:1});
  const id = crypto.randomUUID();
  db.query("INSERT INTO voice_operations(key,intent,client_id,target,status) VALUES ('op','intent',?,?,'pending')").run(id,s.id);
  const status = () => db.query("SELECT status FROM voice_operations WHERE key='op'").get();
  s.send('задача', undefined, { clientMessageId: id });
  const call = calls[0];
  call.start();
  if (harness === 'codex') {
    call.options.onEvent(codexMessage('Готово','final_answer'));
    expect(status()).toEqual({status:'accepted'});
    call.options.onEvent({method:'turn/completed',params:{turn:{status:'failed'}}});
  } else {
    call.options.onEvent({type:'result',is_error:true,result:'Ошибка'});
  }
  call.end(true);
  await tick();
  expect(status()).toEqual({status:'failed'});
});

test('после сбоя до вызова инструмента квитанция неопределённая, автоматического повтора нет',()=>{
  const {db} = setup();
  db.run("INSERT INTO voice_operations(key,intent,client_id,target,status) VALUES ('op','intent','unused',1,'pending')");
  const restored = setup(db);
  expect(db.query("SELECT status FROM voice_operations WHERE key='op'").get()).toEqual({status:'uncertain'});
  expect(restored.calls).toHaveLength(0);
});

test('голосовая квитанция после сбоя между финальным событием и завершением адаптера', async () => {
  const {db, calls, create} = setup();
  const specialist = await create({harness:'codex', parentId:1});
  const id = crypto.randomUUID();
  db.run("INSERT INTO voice_operations(key,intent,client_id,target,status) VALUES ('op','intent',?,?,'pending')", [id,specialist.id]);
  specialist.send('задача', undefined, { clientMessageId: id });
  calls[0].start();
  calls[0].options.onEvent(codexMessage('Готово','final_answer'));
  const snapshot = Database.deserialize(db.serialize());
  try {
    const restored = setup(snapshot);
    expect(snapshot.query("SELECT status FROM voice_operations WHERE key='op'").get()).toEqual({status:'outcome_unknown'});
    expect(restored.calls.some(call => call.text.includes('задача'))).toBe(false);
    expect(history(restored.sessions.get(specialist.id))).toEqual(['user задача']);
  } finally { snapshot.close(); }
  calls[0].end(false);
  await tick();
});

test('голосовая квитанция при позднем прерывании согласована с завершением хода', async () => {
  const {db, calls, create, published} = setup();
  const specialist = await create({harness:'claude', parentId:1});
  const id = crypto.randomUUID();
  db.run("INSERT INTO voice_operations(key,intent,client_id,target,status) VALUES ('op','intent',?,?,'pending')", [id,specialist.id]);
  specialist.send('задача', undefined, { clientMessageId: id });
  calls[0].start();
  specialist.interrupt('late');
  calls[0].answer('Блокер: нет доступа');
  await tick();
  expect(published).toContainEqual({type:'interrupt_result',requestId:'late',outcome:'completed'});
  expect(db.query("SELECT status FROM voice_operations WHERE key='op'").get()).toEqual({status:'blocked'});
});


test('отложенная рассылка пропускает старую запись звонка и сохраняет курсор', async () => {
  const {db} = setup();
  const cursor = writeEvent(db, 1, {type:'result', result:'голос', callId:'call'});
  db.query('INSERT INTO secretary_replies (cursor, seen) VALUES (?, 0)').run(cursor);
  const notifications: object[] = [];
  await publishUnread(db, {type:'secretary_reply', cursor, text:'голос'}, event => notifications.push(event));
  expect(notifications).toEqual([]);
  expect(unreadCounts(db).counts).toEqual({});
  expect(replies(db, 0)).toEqual({items:[], through:cursor, hasMore:false});
  expect(replies(db, cursor).items).toEqual([]);
  db.close();
});

for (const seen of [false, true]) {
  test(`после отказа регистрации восстанавливается один подтверждённый ответ, раннее чтение ${seen}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reply-recovery-'));
    const path = join(dir, 'history.sqlite');
    let db = openDatabase(path);
    try {
      const {calls, sessions, published} = setup(db);
      sessions.get(1).send('вопрос');
      calls[0].start();
      calls[0].options.onEvent({type:'result', result:'ответ'});
      const cursor = chatPage(db, 1).messages.at(-1)!.cursor;
      const receipts = seen ? [sessions.replySeen(cursor), sessions.replySeen(cursor)] : [];
      db.exec("CREATE TEMP TRIGGER broken BEFORE INSERT ON secretary_replies BEGIN SELECT RAISE(FAIL,'disk'); END");
      calls[0].end(true);
      await tick();
      expect(await Promise.all(receipts)).toEqual(seen ? [false, false] : []);
      expect(replyHello(db).replyCursor).toBe(0);
      expect(published.some(e => e.type === 'secretary_reply')).toBe(false);
      expect(() => setup(db)).toThrow('disk');
      for (let i = 0; i < 2; i++) {
        db.close();
        db = openDatabase(path);
        const restored = setup(db);
        expect(replyHello(db).replyCursor).toBe(cursor);
        expect(replies(db, 0).items).toEqual(seen || i ? [] : [{confirmed:true, cursor, text:'ответ'}]);
        expect(unreadCounts(db).counts).toEqual(seen || i ? {} : {1:1});
        expect(restored.sessions.replySeen(cursor)).toBe(true);
        expect(restored.published.some(e => e.type === 'secretary_reply')).toBe(false);
      }
    } finally {
      db.close();
      rmSync(dir, {recursive:true, force:true});
    }
  });
}

for (const seen of [false, true]) test('отказ INSERT confirmed_replies сохраняет успешный ход, прочитан '+seen, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'confirmed-'));
  const path = join(dir, 'history.sqlite');
  let db = openDatabase(path);
  try {
    const {calls, sessions} = setup(db);
    sessions.get(1).send('вопрос');
    calls[0].start();
    calls[0].options.onEvent({type:'result', result:'A'});
    const cursor = chatPage(db, 1).messages.at(-1)!.cursor;
    const receipt = seen && sessions.replySeen(cursor);
    db.exec("CREATE TEMP TRIGGER broken BEFORE INSERT ON confirmed_replies BEGIN SELECT RAISE(FAIL,'disk'); END");
    calls[0].end(true);
    await tick();
    if (seen) expect(await receipt).toBe(true);
    for (let i = 0; i < 2; i++) {
      db.close();
      db = openDatabase(path);
      setup(db);
      expect(replies(db, 0)).toEqual({items:seen ? [] : [{confirmed:true, cursor,text:'A'}], through:cursor, hasMore:false});
      expect(unreadCounts(db).counts).toEqual(seen ? {} : {1:1});
    }
  } finally {
    db.close();
    rmSync(dir, {recursive:true, force:true});
  }
});

for (const owner of [false, true]) test('догоняющая рассылка A+B без дублей, owner_reply '+owner, async () => {
  const {db, sessions, calls, published} = setup();
  const main = sessions.get(1);
  db.exec("CREATE TEMP TRIGGER broken BEFORE INSERT ON secretary_replies BEGIN SELECT RAISE(FAIL,'disk'); END");
  main.send('первый');
  calls[0].start();
  calls[0].answer('A');
  await tick();
  const notifications = () => published.filter(e => e.type === 'secretary_reply').map(e => e.text);
  expect(notifications()).toEqual([]);
  db.exec('DROP TRIGGER broken');
  sessions.setExperimentalMode(owner);
  main.send('второй');
  calls[1].start();
  if (owner) main.replyToUser('B');
  calls[1].answer('B');
  await tick();
  expect(notifications()).toEqual(['A','B']);
  main.send('третий');
  calls[2].start();
  calls[2].answer('C');
  await tick();
  expect(notifications()).toEqual(owner ? ['A','B'] : ['A','B','C']);
  expect(replies(db,0).items.map(item => item.text)).toEqual(notifications());
  db.close();
});

for (const outcome of ['unknown', 'stop', 'failed']) test('терминальное событие без успеха после открытия SQLite: '+outcome, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'terminal-'));
  const path = join(dir, 'history.sqlite');
  let db = openDatabase(path);
  try {
    const {calls, sessions, published} = setup(db);
    const main = sessions.get(1);
    main.send('вопрос');
    calls[0].start();
    calls[0].options.onEvent({type:'result', result:'черновик'});
    const cursor = chatPage(db, 1).messages.at(-1)!.cursor;
    const receipt = sessions.replySeen(cursor);
    if (outcome !== 'unknown') {
      if (outcome === 'stop') main.stop();
      calls[0].end(outcome === 'stop');
      expect(await receipt).toBe(false);
      await tick();
    }
    expect(published.some(e => e.type === 'secretary_reply')).toBe(false);
    db.close();
    db = openDatabase(path);
    const restored = setup(db);
    expect(chatPage(db, 1).messages.some(m => m.cursor === cursor)).toBe(true);
    expect(restored.published.some(e => e.type === 'secretary_reply')).toBe(false);
    expect(replies(db, 0)).toEqual({items:[], through:0, hasMore:false});
    expect(() => restored.sessions.replySeen(cursor)).toThrow('Ответ не найден');
  } finally {
    db.close();
    rmSync(dir, {recursive:true, force:true});
  }
});

test('две ранние квитанции относятся только к последнему успешному финалу', async () => {
  const {db, calls, sessions, published} = setup();
  const main = sessions.get(1);
  for (const action of ['interrupt', 'stop', 'failed', 'success']) {
    main.send('вопрос');
    const call = calls.at(-1)!;
    call.start();
    call.options.onEvent(codexMessage('первый', 'final_answer'));
    const first = sessions.replySeen(chatPage(db, 1).messages.at(-1)!.cursor);
    call.options.onEvent(codexMessage('второй', 'final_answer'));
    expect(await first).toBe(false);
    const cursor = chatPage(db, 1).messages.at(-1)!.cursor;
    const receipts = [sessions.replySeen(cursor), sessions.replySeen(cursor)];
    if (action === 'interrupt') main.interrupt();
    if (action === 'stop') main.stop();
    if (action === 'failed') call.options.onEvent({method:'turn/completed', params:{turn:{status:'failed'}}});
    call.end(true);
    const ok = action === 'success';
    expect(await Promise.all(receipts)).toEqual([ok, ok]);
    await tick();
    setup(db);
    expect(replyHello(db).replyCursor).toBe(ok ? cursor : 0);
    expect(unreadCounts(db).counts).toEqual({});
  }
  expect(published.some(e => e.type === 'secretary_reply')).toBe(false);
});

test('ошибка отметки прочтения не подтверждает её другому клиенту', async () => {
  const {db, sessions, calls} = setup();
  sessions.get(1).send('вопрос');
  calls[0].start();
  calls[0].answer('ответ');
  await tick();
  const cursor = replyHello(db).replyCursor;
  db.exec("CREATE TRIGGER broken AFTER UPDATE ON secretary_replies BEGIN SELECT RAISE(FAIL,'disk'); END");
  expect(() => sessions.replySeen(cursor)).toThrow('disk');
  expect(unreadCounts(db).counts).toEqual({1:1});
  db.exec('DROP TRIGGER broken');
  expect(sessions.replySeen(cursor)).toBe(true);
  expect(sessions.replySeen(cursor)).toBe(true);
  expect(unreadCounts(db).counts).toEqual({});
});

for (const reason of ['offline', 'missing harness']) test('Node сразу показывает отменяемую очередь: '+reason, async () => {
  const {create, node, sessions, published, calls} = machines();
  const thread = await create({nodeId:node.id});
  if (reason === 'offline') node.online = false;
  else node.harnesses = [];
  const clientMessageId = crypto.randomUUID();
  thread.send('не запускать', [], { inputFiles: [], clientMessageId });
  const snapshot = () => published.findLast(e => e.type === 'queue')?.items;
  expect(snapshot()).toMatchObject([{text:'не запускать', clientMessageId, delivering:false}]);
  thread.cancelQueued(snapshot()[0].id);
  expect(snapshot()).toEqual([]);
  node.online = true;
  node.harnesses = ['claude'];
  sessions.resumePending();
  expect(calls).toHaveLength(0);
  expect(history(thread)).toEqual(['cancelled не запускать']);
});

test('обратный маршрут переживает рестарт очереди и отчёта, но не переносится на личное сообщение', async () => {
  const {db, sessions, node, create} = machines();
  const mac = await create({nodeId:node.id});
  node.online = false;
  sessions.sendToSpecialist(mac.id, 'ping', {delegated:true});
  const online = machines(db);
  online.sessions.resumePending();
  const [ping] = online.calls;
  expect(ping.text).toBe('ping');
  ping.start();
  ping.options.onEvent({type:'result', result:'pong'});
  expect(db.query('SELECT child_id, parent_id FROM pending_reports').values()).toEqual([[mac.id,1]]);
  const next = machines(db);
  expect(next.sessions.get(1).queue.list()).toMatchObject([{reportText:'pong'}]);
  expect(db.query('SELECT * FROM pending_reports').all()).toEqual([]);
  const last = machines(db);
  last.sessions.resumePending();
  last.sessions.resumePending(node.id);
  expect(last.calls).toHaveLength(1);
  last.calls[0].start();
  last.calls[0].answer('NO_REPLY');
  await tick();
  expect(last.sessions.chatHistory(1, 20).filter(m => m.kind === 'report')).toMatchObject([{text:'pong'}]);
  expect(last.sessions.get(mac.id).info.parent_id).toBeNull();
});

test('срочное поручение не объединяется с личным сообщением, даже если у них одинаковый текст', async () => {
  const {sessions, node, create, calls} = machines();
  const mac = await create({nodeId:node.id});
  node.online = false;
  mac.send('позже');
  sessions.sendToSpecialist(mac.id, 'ping', {delegated:true, immediate:true});
  mac.send('ping', [], { immediate: true });
  node.online = true;
  sessions.resumePending(node.id);
  expect(calls[0].text).toBe('ping');
  calls[0].start();
  calls[0].answer('pong');
  await tick();
  expect(calls[1].text).toBe('ping');
  expect(calls[2].text).toContain('] pong');
  calls[1].start();
  calls[1].answer('личное');
  calls[2].start();
  calls[2].answer('NO_REPLY');
  await tick();
  expect(sessions.get(1).queue.length).toBe(0);
  expect(calls.map(c => c.text)).toHaveLength(4);
});

test('после восстановления активного локального поручения отчёт возвращается Secretary', async () => {
  const {db, sessions, create, calls} = setup();
  const child = await create();
  sessions.sendToSpecialist(child.id, 'ping', {delegated:true});
  calls[0].start();
  const restored = setup(db);
  restored.sessions.resumePending();
  restored.calls[0].start();
  restored.calls[0].answer('pong');
  await tick();
  expect(restored.calls[1].text).toContain('] pong');
});

for (const delegated of [true, false]) test('событие агента не меняет маршрут после рестарта, delegated=' + delegated, async () => {
  const {db, sessions, create, calls} = setup();
  const thread = await create();
  if (delegated) sessions.sendToSpecialist(thread.id, 'ping', {delegated:true});
  else thread.send('личное');
  calls[0].start();
  calls[0].options.onEvent({type:'user', ...(!delegated && {delegated:true}),
    message:{role:'user', content:[{type:'tool_result', content:'ok'}]}});
  const restored = setup(db);
  restored.sessions.resumePending();
  restored.calls[0].start();
  restored.calls[0].answer('ответ');
  await tick();
  expect(restored.calls).toHaveLength(delegated ? 2 : 1);
  if (delegated) expect(restored.calls[1].text).toContain('] ответ');
});

test('после лимита на Mac отчёт уходит один раз, принятого поручения в расписании нет', async () => {
  const {db, sessions, create, calls, node} = machines();
  const mac = await create({nodeId:node.id});
  sessions.sendToSpecialist(mac.id, 'ping', {delegated:true});
  calls[0].start();
  calls[0].options.onEvent({type:'result', is_error:true, result:'Usage limit reached'});
  calls[0].end(false);
  await tick();
  expect(calls[1].text).toContain('Упёрся в лимит');
  calls[1].start();
  calls[1].answer('NO_REPLY');
  await tick();
  expect(sessions.schedules.list([mac.id])).toEqual([]);
  const restored = machines(db);
  restored.sessions.schedules.tick(Date.now()+86400000);
  expect(restored.calls).toHaveLength(0);
});

test('independentVoice сохраняет маршрут при рестарте хода и не продолжает после лимита', async () => {
  const { db, sessions, create, calls } = setup();
  const { id } = await create({parentId:1});
  await createDispatcher(sessions).execute('send', {id, message:'звонок', clientMessageId:crypto.randomUUID()});
  calls[0].start();
  const resumed = setup(db);
  resumed.sessions.resumePending();
  resumed.calls[0].start();
  resumed.calls[0].options.onEvent({type:'result', is_error:true, result:'Usage limit reached'});
  resumed.calls[0].end(false);
  await tick();
  expect(resumed.calls).toHaveLength(1);
  expect(resumed.sessions.schedules.list([id])).toEqual([]);
  const next = setup(db);
  next.sessions.get(id).send('прямое сообщение');
  next.calls[0].start();
  next.calls[0].answer('обычный ответ');
  await tick();
  expect(next.calls[1].text).toContain('] обычный ответ');

});

test('independentVoice и прямое срочное сообщение не объединяются после перезапуска Node', async () => {
  const { db, sessions, create, node } = machines();
  const { id } = await create({parentId:1, nodeId:node.id});
  node.online = false;
  sessions.get(id).send('позже');
  await createDispatcher(sessions).execute('send', {id, message:'звонок', mode:'interrupt'});
  sessions.get(id).send('прямое', [], { immediate: true });
  const online = machines(db);
  online.sessions.resumePending();
  expect(online.calls[0].text).toBe('звонок');
  online.calls[0].start();
  online.calls[0].answer('ответ для звонка');
  await tick();
  expect(online.calls).toHaveLength(2);
  expect(online.calls[1].text).toBe('прямое');
});

test('отчёт Worker ждёт конца independentVoice и обрабатывается отдельным ходом', async () => {
  const { sessions, create, calls } = setup();
  const target = await create({parentId:1});
  const worker = await create({parentId:target.id});
  await createDispatcher(sessions).execute('send', {id:target.id, message:'звонок'});
  calls[0].start();
  calls[0].options.onSteer!(async (_, dispatch) => { dispatch(); return 'accepted'; });
  worker.send('задача');
  calls[1].start();
  calls[1].answer('итог Worker');
  await tick();
  calls[0].answer('личное');
  await tick();
  expect(calls[2].text).toContain('] итог Worker');
  calls[2].start();
  calls[2].answer('итог Specialist');
  await tick();
  expect(calls).toHaveLength(4);
  expect(calls[3].text).toContain('] итог Specialist');
});

function publicationTest(publish: (event: any) => void) {
  const env = setup(undefined, undefined, undefined, publish);
  const main = env.sessions.get(1);
  async function answer(text: string) {
    main.send('вопрос');
    const call = env.calls.at(-1)!;
    call.start();
    if (env.sessions.experimentalMode && text !== 'NO_REPLY') main.replyToUser(text);
    call.answer(text);
    await tick();
    expect(main.info.status).toBe('idle');
    return replyHello(env.db).replyCursor;
  }
  return {...env, main, answer};
}

for (const failure of ['unreadCounts', 'B']) test('сбой рассылки не прерывает ход и не повторяет отправленное: '+failure, async () => {
  const sent: string[] = [];
  let broken = true;
  const counts: number[] = [];
  const {db, sessions, answer} = publicationTest(event => {
    if (broken && (event.type === failure || (event.type === 'secretary_reply' && event.text === failure)))
      throw new Error('publish failed');
    if (event.type === 'unreadCounts') counts.push(event.counts[1]);
    if (event.type === 'secretary_reply') sent.push(event.text);
  });
  db.exec("CREATE TEMP TRIGGER broken BEFORE INSERT ON secretary_replies BEGIN SELECT RAISE(FAIL,'disk'); END");
  await answer('A');
  await answer('B');
  db.exec('DROP TRIGGER broken');
  db.run('UPDATE owner_chat_migration SET through_cursor=(SELECT max(rowid) FROM events)');
  sessions.setExperimentalMode(failure === 'unreadCounts');
  await answer('C');
  expect(sent).toEqual(failure === 'B' ? ['A'] : ['C']);
  broken = false;
  if (failure === 'unreadCounts') await answer('NO_REPLY');
  expect(counts).toEqual(failure === 'B' ? [3] : [1]);
  await answer('D');
  expect(sent).toEqual(failure === 'B' ? ['A','B','C','D'] : ['C','D']);
});

test('после отложенного сбоя тихий ход пропускает прочитанное и удалённое', async () => {
  const sent: string[] = [];
  let broken = true;
  const {db, sessions, answer} = publicationTest(event => {
    if (event.type !== 'secretary_reply') return;
    if (broken) return Promise.reject(new Error('async publish failed'));
    sent.push(event.text);
  });
  const read = await answer('прочитано');
  const removed = await answer('удалено');
  await answer('осталось');
  sessions.replySeen(read);
  db.query('DELETE FROM events WHERE rowid = ?').run(removed);
  broken = false;
  await answer('NO_REPLY');
  expect(sent).toEqual(['осталось']);
});

test('сбой публикации раннего прочтения не отменяет квитанции двух клиентов', async () => {
  const seen: number[] = [];
  let broken = true;
  const {db, calls, sessions, published, main, answer} = publicationTest(event => {
    if (event.type !== 'replySeen') return;
    if (broken) throw new Error('receipt failed');
    seen.push(event.cursor);
  });
  main.send('вопрос');
  calls[0].start();
  calls[0].options.onEvent({type:'result', result:'ответ'});
  const cursor = chatPage(db, 1).messages.at(-1)!.cursor;
  const first = sessions.replySeen(cursor);
  const deadline = Date.now();
  await Bun.sleep(20);
  const receipts = [first, sessions.replySeen(cursor)];
  calls[0].end(true);
  expect(await Promise.all(receipts)).toEqual([true, true]);
  expect(db.query('SELECT seen_at FROM reply_times WHERE cursor=?').values(cursor)[0][0]).toBeLessThanOrEqual(deadline);
  await tick();
  broken = false;
  await answer('NO_REPLY');
  await answer('NO_REPLY');
  expect(seen).toEqual([cursor]);
  expect(published.some(event => event.type === 'secretary_reply')).toBe(false);
});

test('браузер: уточнения до и после ACK остаются в одном ходе, по одному и без прерывания', async () => {
  const {sessions, calls} = setup();
  const s = sessions.get(1);
  const send = (text:string, key:string = crypto.randomUUID()) =>
    s.send(text, [], { inputFiles: [], clientMessageId: key, ownerInput: {steer:true} });
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  send('A', first);
  send('B', second);
  send('C');
  expect(s.queue.list().map(m=>m.text)).toEqual(['A','B','C']);
  calls[0].start();
  const received:string[] = [];
  const ack = Promise.withResolvers<'accepted'>();
  calls[0].options.onSteer!(async (text, dispatch) => {
    dispatch();
    received.push(text);
    return text === 'B' ? ack.promise : 'accepted';
  });
  send('B', second);
  send('D');
  await tick();
  expect(received).toEqual(['B']);
  expect(history(s)).toEqual(['user A']);
  ack.resolve('accepted');
  await tick();
  expect(received).toEqual(['B','C','D']);
  expect(history(s)).toEqual(['user A','user B','user C','user D']);
  expect(calls[0].options.interrupt.aborted).toBe(false);
  calls[0].answer('готово'); await tick();
  send('A', first); send('B', second);
  expect(calls).toHaveLength(1);
});

test('браузер: без канала уточнение ждёт следующего хода без прерывания', async () => {
  const {sessions, calls} = setup();
  const s = sessions.get(1);
  s.send('A'); calls[0].start();
  s.send('B', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {steer:true} });
  expect(s.queue.list()[0]).toMatchObject({text:'B',mode:'steer',delivering:false});
  expect(calls[0].options.interrupt.aborted).toBe(false);
  calls[0].answer('готово'); await tick();
  expect(calls.map(c=>c.text)).toEqual(['A','B']);
  calls[1].start(); calls[1].answer('готово'); await tick();
  expect(history(s)).toEqual(['user A','user B']);
});

test('браузер: приоритетное уточнение не вытесняет текст из активного хода', async () => {
  const {sessions, calls} = setup();
  const s = sessions.get(1);
  s.send('A');
  s.send('B', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {steer:true} });
  s.sendDelegated('priority', 'steer');
  calls[0].start();
  const received:string[] = [];
  calls[0].options.onSteer!(async (text, dispatch) => {
    dispatch();
    received.push(text);
    return 'accepted';
  });
  await tick();
  expect(received).toEqual(['B','priority']);
  calls[0].answer('готово'); await tick();
  expect(calls).toHaveLength(1);
});

test('браузер: отмена предыдущего сообщения на Node разблокирует уточнения без нового ввода', async () => {
  const {create, calls} = machines();
  const remote = await create({nodeId:'n'});
  remote.send('A', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  calls[0].start();
  const received:string[] = [];
  calls[0].options.onSteer!(async (text, dispatch) => {
    dispatch();
    received.push(text);
    return 'accepted';
  });
  const blocker = remote.send('X', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {steer:false} });
  for (const text of ['B','C']) remote.send(text, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {steer:true} });
  await tick();
  expect(received).toEqual([]);
  remote.cancelQueued(blocker);
  await tick();
  expect(received).toEqual(['B','C']);
  calls[0].end(true); await tick();
  expect(calls).toHaveLength(1);
});

test('Reports: явный выбор переживает перезапуск, активный ход сохраняет свои инструкции', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reports-'));
  const file = join(dir,'history.sqlite');
  try {
    let env = setup(openDatabase(file));
    expect(env.sessions.intermediateReports).toBe(true);
    for (const enabled of [false,true]) {
      const main = env.sessions.get(1);
      main.send('проверка');
      const call = env.calls[0];
      call.start();
      env.sessions.setIntermediateReports(enabled);
      expect(main.context.systemPrompt).toBe(call.options.systemPrompt);
      call.answer('NO_REPLY');
      await tick();
      env.db.close();
      env = setup(openDatabase(file));
      expect(env.sessions.intermediateReports).toBe(enabled);
      const before = call.options.systemPrompt!.split('\n');
      const after = env.sessions.get(1).context.systemPrompt!.split('\n');
      expect(after).toHaveLength(before.length);
      expect(after.filter((line,i) => line !== before[i])).toEqual([expect.stringContaining('Пока задача выполняется')]);
      expect(env.sessions.experimentalMode).toBe(false);
    }
    env.db.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

for (const experimental of [false,true]) for (const enabled of [true,false]) {
  test(`Reports: карточки, повтор, блокер, общий итог (progress=${enabled}, experimental=${experimental})`, async () => {
    const {db,sessions,create,calls} = setup();
    sessions.setExperimentalMode(experimental);
    sessions.setIntermediateReports(enabled);
    const main = sessions.get(1);
    const first = await create({parentId:1});
    const second = await create({parentId:1});
    const progress = 'Исправление готово, проверка продолжается.';
    const blocker = 'Нужен ваш выбор проекта.';
    const final = 'Обе проверки пройдены.';
    // Scripted harness answers exercise the actual delivery paths, not model reasoning.
    for (const [source, report, response] of [
      [first,'Ошибка устранена',enabled ? progress : ''],
      [first,'Ошибка устранена',''],
      [second,'Требуется выбор проекта',blocker],
      [second,'Проверка завершена',final],
    ] as const) {
      source.send('проверить');
      const worker = calls.at(-1)!;
      expect(worker.options.systemPrompt).not.toContain('## Reports');
      worker.start();
      worker.answer(report);
      await tick();
      const call = calls.at(-1)!;
      expect(call.text).toContain('[report #'+source.id+' ');
      const prompt = call.options.systemPrompt!;
      expect(prompt.match(/^## Reports$/gm)).toHaveLength(1);
      expect(prompt.match(/^- Пока задача выполняется.*$/gm)).toEqual([
        enabled ? expect.stringContaining('значимом прогрессе') : expect.stringContaining('NO_REPLY')
      ]);
      expect(prompt).toContain('Объединяй связанные отчёты');
      expect(prompt).toContain('без новых сведений');
      expect(prompt).toContain('решение владельца');
      expect(prompt).toContain('всей задачи');
      expect(prompt.includes('reply_to_user')).toBe(experimental);
      call.start();
      if (experimental && response) main.replyToUser(response);
      call.answer(experimental || !response ? 'NO_REPLY' : response);
      await tick();
    }
    const messages = chatPage(db,1).messages;
    expect(messages.filter(m=>m.kind==='report')).toHaveLength(4);
    expect(messages.filter(m=>m.kind==='agent').map(m=>m.text)).toEqual(enabled ? [progress,blocker,final] : [blocker,final]);
    db.close();
  });
}

test('#204 просьба Owner в чате и финальная расшифровка дают по одной карточке без запуска модели', async () => {
  const {sessions,calls} = setup();
  const main = sessions.get(1);
  for (const voice of [false,true]) {
    const key = crypto.randomUUID();
    for (let i=0;i<2;i++) main.send('Когда приду домой, напомни купить продукты', [], { voice, inputFiles: [], clientMessageId: key, ownerInput: true });
  }
  await tick();
  expect(calls).toHaveLength(0);
  expect(history(main)).toHaveLength(2);
  expect(main.events().filter(e => e.type === 'owner_reply').map(e => e.text)).toEqual([
    'Купить продукты. Для настройки открой карточку на телефоне.', 'Купить продукты. Для настройки открой карточку на телефоне.',
  ]);
});

test('#204 MCP использует только поручение принятого хода Owner и не выполняет его повторно',async () => {
  const {sessions,calls} = setup();
  const api = createDispatcher(sessions);
  const main = sessions.get(1);
  const request = 'Напомни купить хлеб, когда вернусь домой';
  main.send(request);
  await tick();
  calls[0].start();
  await expect(api.execute('geo_reminders',{op:'apply'})).rejects.toThrow();
  calls[0].end(true);
  await tick();
  main.send(request, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: true });
  await tick();
  expect(calls).toHaveLength(1);
  expect(main.events().some(e=>e.type==='owner_reply' && e.text.includes('Купить хлеб'))).toBe(true);
  await expect(api.execute('geo_reminders',{op:'apply'})).rejects.toThrow();
});

test('#204 уточнение о другой задаче не меняет напоминание при возвращении',async () => {
  const {sessions,calls} = setup();
  const main = sessions.get(1);
  const send = (text:string)=>main.send(text, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: true });
  send('Когда приду домой, напомни купить продукты');
  send('Напомни о встрече в пять');
  await tick();
  calls[0].start();
  calls[0].end(true);
  await tick();
  send('Лучше напомни купить молоко');
  await tick();
  expect(calls).toHaveLength(2);
  calls[1].start();
  calls[1].end(true);
  await tick();
});
test('повтор фото доступен только для отменённого сообщения Owner с квитанцией этой Session', async () => {
  const {db,sessions,calls,create,published} = setup();
  const photo = {type:'image/png', data:'iVBORw0KGgo='};
  const id = crypto.randomUUID();
  const target = sessions.get(1);
  target.send('подпись', [photo], { inputFiles: [], clientMessageId: id, ownerInput: {} });
  sessions.stop(1);
  calls.at(-1)!.end(false);
  await tick();
  const cancelled = published.find(e => e.type === 'cancelled');
  const live = (event:object, session = 1) => chatMessage(event, '', session, db);
  expect(live(cancelled)).toMatchObject({kind:'cancelled', clientMessageId:id, canRetryPhoto:true});
  expect(chatPage(db,1).messages.at(-1)).toMatchObject({canRetryPhoto:true, images:[photo], text:'подпись'});
  expect(live(cancelled,2)).not.toHaveProperty('canRetryPhoto');
  for (const change of [
    {clientMessageId:undefined}, {clientMessageId:crypto.randomUUID()}, {queueId:0},
    {type:'delivery_uncertain'}, {type:'user'}, {text:'подмена'}, {images:[]},
    {mode:'follow_up'}, {plainMessage:false}, {report:{id:2}}, {reportId:2}, {system:true},
  ]) expect(live({...cancelled,...change})).not.toHaveProperty('canRetryPhoto');

  db.run("UPDATE request_steps SET state='unknown' WHERE id=?", [cancelled.queueId]);
  expect(live(cancelled)).not.toHaveProperty('canRetryPhoto');

  const other = await create();
  for (const [immediate,voice] of [[true,false],[false,true],[false,false]]) {
    other.send('', [photo], { immediate, voice, inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
    sessions.stop(other.id);
    calls.at(-1)!.end(false);
    await tick();
    const last = chatPage(db,other.id).messages.at(-1);
    expect(last?.kind).toBe('cancelled');
    expect(last?.kind === 'cancelled' && !!last.canRetryPhoto).toBe(!immediate && !voice);
  }
  const parent = cancelled.queueId;
  other.send('поручение', [photo], { inputFiles: [], clientMessageId: crypto.randomUUID(), parent });
  sessions.stop(other.id);
  calls.at(-1)!.end(false);
  await tick();
  const delegated = chatPage(db,other.id).messages.at(-1);
  expect(delegated).toMatchObject({kind:'cancelled', text:'поручение'});
  expect(delegated).not.toHaveProperty('canRetryPhoto');

  for (const accepted of [false, true]) {
    const next = crypto.randomUUID();
    target.send('ещё', [photo], { inputFiles: [], clientMessageId: next, ownerInput: {} });
    if (accepted) calls.at(-1)!.start();
    else calls.at(-1)!.options.onDispatching();
    sessions.stop(1);
    calls.at(-1)!.end(false);
    await tick();
    const row = chatPage(db,1).messages.find(m => 'clientMessageId' in m && m.clientMessageId === next);
    expect(row).toMatchObject({kind:accepted ? 'user' : 'uncertain', text:'ещё'});
    expect(row).not.toHaveProperty('canRetryPhoto');
  }
  db.close();
});

for (const specialist of [false,true]) for (const voice of [false,true])
test(`отмена фото до передачи в активном чате сохраняет ручной повтор, специалист=${specialist}, голос=${voice}`,async()=>{
  const {db,sessions,calls,create,published}=setup();
  const target=specialist ? await create() : sessions.get(1);
  target.send('первый', [], { voice, inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  calls[0].start();
  const photo={type:'image/png',data:'iVBORw0KGgo='};
  const key=crypto.randomUUID();
  target.send('фото', [photo], { inputFiles: [], clientMessageId: key, ownerInput: {steer:true} });
  sessions.stop(target.id);
  calls[0].end(false);
  await tick();
  const cancelled=published.find(e=>e.type==='cancelled' && e.clientMessageId===key);
  expect(cancelled.mode).toBe(voice?'follow_up':'steer');
  const live=chatMessage(cancelled,'',target.id,db);
  expect(live).toMatchObject({kind:'cancelled',canRetryPhoto:true});
  if (live?.kind!=='cancelled') throw Error('нет отмены');
  expect(live.retryPhotoId).toBeString();
  archiveEvents(db);
  const row=chatPage(db,target.id).messages.find(m=>m.kind==='cancelled' && m.clientMessageId===key);
  expect(row).toMatchObject({retryPhotoId:live.retryPhotoId});
  expect(calls).toHaveLength(1);
});

test('Stop перед ACK steer не теряет подтверждение до дедлайна',async()=>{
  const {db,sessions,calls}=setup();
  const s=sessions.get(1);
  s.send('первый'); calls[0].start();
  const ack=Promise.withResolvers<'accepted'>();
  calls[0].options.onSteer!(async (_,dispatch)=>{dispatch();return ack.promise});
  const key=crypto.randomUUID();
  s.send('второй', [], { inputFiles: [], clientMessageId: key, ownerInput: {steer:true} });
  await tick();
  sessions.stop(1);
  expect(s.clientReceipt(key).delivery).toBe('uncertain');
  ack.resolve('accepted');
  await tick();
  calls[0].end(false);
  await tick();
  expect(s.clientReceipt(key).delivery).toBe('accepted');
  expect(calls).toHaveLength(1);
  const restored=setup(Database.deserialize(db.serialize()));
  expect(restored.sessions.get(1).clientReceipt(key).delivery).toBe('accepted');
  expect(restored.calls).toHaveLength(0);
});

test('две копии отменённого фото дают одну замену независимо от вкладки', async () => {
  const {db,sessions,calls} = setup();
  const target = sessions.get(1);
  const photo = {type:'image/png', data:'iVBORw0KGgo='};
  const id = crypto.randomUUID();
  const send = (key:string) => target.send('фото', [photo], { inputFiles: [], clientMessageId: key, ownerInput: {} });
  send(id);
  sessions.stop(1);
  calls.at(-1)!.end(false);
  await tick();
  const read = () => chatPage(db,1).messages.find(m => m.kind==='cancelled');
  const a = read(), b = read();
  if (a?.kind!=='cancelled' || b?.kind!=='cancelled') throw Error('нет отмены');
  expect(a.retryPhotoId).toBeDefined();
  expect(a.retryPhotoId).not.toBe(id);
  send(a.retryPhotoId!);
  calls.at(-1)!.start();
  send(b.retryPhotoId!);
  expect(calls).toHaveLength(2);
  expect(read()).not.toHaveProperty('canRetryPhoto');
  expect(chatPage(db,1).messages.filter(m=>m.kind==='user')).toHaveLength(1);
  calls.at(-1)!.end(true);
  await tick();
});


test('браузер: фото с текстом до ACK не ждут старый отчёт и не прерывают ход', async () => {
  const {sessions, calls} = setup();
  const s = sessions.get(1);
  const photo = {type:'image/png', data:'iVBORw0KGgo='};
  const users = () => s.events().filter(e => e.type === 'user').map(e => e.message.content);
  s.send('A');
  s.enqueueReport('[report #42 codex /tmp] старый отчёт');
  s.interrupt('stop');
  s.send('фото', [photo], { immediate: true });
  expect(calls[0].options.interrupt.aborted).toBe(true);
  calls[0].end(false); await tick();
  expect(calls[1].text).toBe('фото');
  expect(s.queue.list().map(m => m.text)).toEqual(['фото', '[report #42 codex /tmp] старый отчёт']);
  expect(s.queue.list().find(m => m.report)?.report?.id).toBe(42);
  const key = crypto.randomUUID();
  const id = s.send('синтетическое уточнение', [], { inputFiles: [], clientMessageId: key, ownerInput: {steer:true} });
  expect(s.deliveryStatus(id)).toBe('queued');
  expect(users()).toEqual([]);
  expect(calls[1].options.interrupt.aborted).toBe(false);
  calls[1].start();
  const received: string[] = [];
  calls[1].options.onSteer!(async (text, dispatch) => {
    dispatch();
    received.push(text);
    return 'accepted';
  });
  await tick();
  expect(received).toEqual(['синтетическое уточнение']);
  expect(users()).toEqual(['фото', 'синтетическое уточнение']);
  expect(s.deliveryStatus(id)).toBe('accepted');
  expect(calls).toHaveLength(2);
  expect(calls[1].options.interrupt.aborted).toBe(false);
  s.send('синтетическое уточнение', [], { inputFiles: [], clientMessageId: key, ownerInput: {steer:true} });
  await tick();
  expect(users()).toEqual(['фото', 'синтетическое уточнение']);
  expect(calls).toHaveLength(2);
  calls[1].answer('готово'); await tick();
  expect(calls[2].text).toContain('старый отчёт');
  expect(users()).toEqual(['фото', 'синтетическое уточнение']);
  calls[2].start(); calls[2].answer('ок'); await tick();
  expect(users()).toEqual(['фото', 'синтетическое уточнение', '[report #42 codex /tmp] старый отчёт']);
  expect(s.queue.list()).toEqual([]);
});

test('браузер: серия быстрых сообщений до и во время ACK идёт по одному без дублей', async () => {
  const {sessions, calls} = setup();
  const s = sessions.get(1);
  const photo = {type:'image/png', data:'iVBORw0KGgo='};
  s.send('фото', [photo]);
  const keys = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const ids = ['раз', 'два', 'три'].map((text, i) => s.send(text, [], { inputFiles: [], clientMessageId: keys[i], ownerInput: {steer:true} }));
  expect(calls[0].options.interrupt.aborted).toBe(false);
  expect(history(s)).toEqual([]);
  calls[0].start();
  const received: string[] = [];
  const gate = Promise.withResolvers<'accepted'>();
  calls[0].options.onSteer!(async (text, dispatch) => {
    dispatch();
    received.push(text);
    return text === 'раз' ? gate.promise : 'accepted';
  });
  await tick();
  expect(received).toEqual(['раз']);
  expect(s.deliveryStatus(ids[0])).toBe('dispatching');
  expect(s.deliveryStatus(ids[1])).toBe('queued');
  expect(history(s)).toEqual(['user фото']);
  s.send('два', [], { inputFiles: [], clientMessageId: keys[1], ownerInput: {steer:true} });
  gate.resolve('accepted'); await tick();
  expect(received).toEqual(['раз', 'два', 'три']);
  expect(history(s)).toEqual(['user фото', 'user раз', 'user два', 'user три']);
  expect(calls).toHaveLength(1);
  expect(calls[0].options.interrupt.aborted).toBe(false);
  calls[0].answer('готово'); await tick();
  expect(history(s)).toEqual(['user фото', 'user раз', 'user два', 'user три']);
});

test('браузер: отказ steer оставляет уточнение в очереди и не маскирует статус', async () => {
  const {sessions, calls} = setup();
  const s = sessions.get(1);
  s.send('B'); calls[0].start();
  calls[0].options.onSteer!(async () => 'rejected');
  const id = s.send('C', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {steer:true} });
  await tick();
  expect(s.deliveryStatus(id)).toBe('queued');
  expect(s.info.status).toBe('running');
  expect(history(s)).toEqual(['user B']);
  expect(calls).toHaveLength(1);
  expect(calls[0].options.interrupt.aborted).toBe(false);
  calls[0].answer('готово'); await tick();
  expect(statuses(s)).toEqual(['running', 'idle', 'running']);
  expect(calls[1].text).toBe('C');
  calls[1].start(); calls[1].answer('готово'); await tick();
  expect(statuses(s)).toEqual(['running', 'idle', 'running', 'idle']);
  expect(history(s)).toEqual(['user B', 'user C']);
});


test('браузер: молчащий steer не зависает и возвращает уточнение в очередь', async () => {
  const saved = harnessTiming.remoteSteerDeadlineMs;
  harnessTiming.remoteSteerDeadlineMs = 20;
  try {
    const {sessions, calls} = setup();
    const s = sessions.get(1);
    s.send('B'); calls[0].start();
    calls[0].options.onSteer!(async () => new Promise(() => {}));
    const id = s.send('C', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {steer:true} });
    await Bun.sleep(40); await tick();
    expect(s.deliveryStatus(id)).toBe('queued');
    expect(history(s)).toEqual(['user B']);
    calls[0].answer('готово'); await tick();
    expect(calls[1].text).toBe('C');
    calls[1].start(); calls[1].answer('готово'); await tick();
    expect(history(s)).toEqual(['user B', 'user C']);
  } finally { harnessTiming.remoteSteerDeadlineMs = saved; }
});

test('браузер: таймаут после отправки steer не повторяет уточнение', async () => {
  const saved = harnessTiming.remoteSteerDeadlineMs;
  harnessTiming.remoteSteerDeadlineMs = 20;
  try {
    const {sessions, calls} = setup();
    const s = sessions.get(1);
    s.send('B'); calls[0].start();
    calls[0].options.onSteer!(async (_text, dispatch) => { dispatch(); return new Promise(() => {}); });
    const id = s.send('C', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {steer:true} });
    await Bun.sleep(40); await tick();
    expect(s.deliveryStatus(id)).toBe('uncertain');
    calls[0].answer('готово'); await tick();
    expect(calls).toHaveLength(1);
    expect(history(s)).toEqual(['user B', 'delivery_uncertain C']);
  } finally { harnessTiming.remoteSteerDeadlineMs = saved; }
});


test('браузер: готовое срочное сообщение другого маршрута блокирует уточнение в активном ходе', async () => {
  const {sessions, calls} = setup();
  const s = sessions.get(1);
  const a = s.send('A');
  const b = s.sendDelegated('B', 'follow_up', crypto.randomUUID(), true);
  s.interrupt('stop');
  calls[0].end(false); await tick();
  expect(calls).toHaveLength(2);
  calls[1].start();
  expect(s.deliveryStatus(b.queueId)).toBe('accepted');
  const c = s.queue.add('C', [], true, false, undefined, [], { mode: 'steer', plainMessage: true, route: ReportRoute.Parent });
  const d = s.sendDelegated('D', 'steer', crypto.randomUUID(), true);
  calls[1].options.onSteer!(async (text, dispatch) => { dispatch(); return 'accepted'; });
  await tick();
  expect(s.deliveryStatus(d.queueId)).toBe('queued');
  expect(s.events().some(e => e.type === 'user' && e.queueId === d.queueId)).toBe(false);
  expect(calls[1].options.interrupt.aborted).toBe(false);
  s.stop(); calls[1].end(false); await tick();
  expect(a).toBeNumber();
});

test('браузер: приостановленное срочное сообщение другого маршрута не блокирует уточнение', async () => {
  const {sessions, calls} = setup();
  const s = sessions.get(1);
  s.send('A');
  const b = s.sendDelegated('B', 'follow_up', crypto.randomUUID(), true);
  s.interrupt('stop');
  calls[0].end(false); await tick();
  expect(calls).toHaveLength(2);
  calls[1].start();
  expect(s.deliveryStatus(b.queueId)).toBe('accepted');
  const c = s.queue.add('C', [], true, false, undefined, [], { mode: 'steer', plainMessage: true, route: ReportRoute.Parent });
  s.db.run('UPDATE pending_messages SET launch_failures = -1 WHERE id = ?', [c.id]);
  const d = s.sendDelegated('D', 'steer', crypto.randomUUID(), true);
  const received: string[] = [];
  calls[1].options.onSteer!(async (text, dispatch) => { dispatch(); received.push(text); return 'accepted'; });
  await tick();
  expect(received).toEqual(['D']);
  expect(s.deliveryStatus(d.queueId)).toBe('accepted');
  expect(s.deliveryStatus(c.id)).toBe('queued');
  expect(calls[1].options.interrupt.aborted).toBe(false);
  calls[1].answer('ok'); await tick();
  s.stop();
});


test.each([true,false])('восстановление голосовой отправки сверяет Session квитанции, совпадение=%s', async same => {
  const {db, create} = setup();
  const target = await create({parentId:1});
  const uuid = crypto.randomUUID();
  target.send('задача', [], { inputFiles: [], clientMessageId: uuid });
  db.run("INSERT INTO voice_operations(key,intent,client_id,target,status) VALUES ('op','intent',?,?,'pending')", [uuid,target.id]);
  // Повреждённая привязка не должна подтверждать чужую отправку.
  if (!same) db.run('UPDATE message_receipts SET session_id=1 WHERE id=?', [uuid]);
  const restored = setup(db);
  expect(db.query("SELECT status FROM voice_operations WHERE key='op'").get())
    .toEqual({status:same ? 'queued' : 'uncertain'});
  expect(restored.calls).toHaveLength(0);
  expect(restored.sessions.get(target.id).queue.list()[0].clientMessageId).toBe(same ? uuid : undefined);
});

for (const state of ['accepted','cancelled','uncertain','legacy','queued']) {
  test('квитанция в LiveChat относится к своему UUID при наличии соседа: ' + state, async () => {
    const { LiveChat } = await import('./live-chat');
    const {db,sessions,calls,create} = setup();
    const target = await create({parentId:1});
    const chat = new LiveChat(sessions, db);
    const send = () => chat.send('моя задача','same',target.id);
    if (state === 'queued') target.send('сосед');
    send();
    if (state === 'accepted') calls[0].start();
    if (state === 'uncertain') calls[0].options.onDispatching();
    if (state === 'cancelled' || state === 'uncertain') {
      sessions.stop(target.id);
      await tick();
    }
    if (state === 'legacy') db.run('UPDATE message_receipts SET pending_id=NULL');
    if (state !== 'queued') target.send('сосед');
    const count = calls.length;
    const result = send();
    expect(calls).toHaveLength(count);
    if (state === 'accepted') expect(result).not.toContain('в очереди');
    if (state === 'queued') expect(result).toContain('в очереди');
    if (state === 'cancelled') expect(result).toContain('отмен');
    if (state === 'legacy' || state === 'uncertain') expect(result).toContain('не подтверждена');
  });
}

test('квитанция в LiveChat при первой отправке занятому Secretary Agent', async () => {
  const { LiveChat } = await import('./live-chat');
  const {db,sessions,calls} = setup();
  sessions.get(1).send('предыдущая задача');
  calls[0].start();
  const result = new LiveChat(sessions, db).send('следующая задача','new',1);
  expect(result).toContain('в очереди');
  expect(calls).toHaveLength(1);
  expect(sessions.get(1).queue.list().map(item => item.text)).toEqual(['следующая задача']);
});

test('R2 UUID: одинаковое намерение повторяется, другой текст или адресат отклоняются', async () => {
  const {create,calls,db} = setup();
  const a = await create({parentId:1});
  const b = await create({parentId:1});
  const id = crypto.randomUUID();
  const sends = [[a,'A'], [a,'A'], [a,'B'], [b,'A']] as const;
  const results = await Promise.allSettled(sends.map(async ([target,text]) => {
    await Promise.resolve();
    return target.sendDelegated(text,'follow_up',id).queueId;
  }));
  expect(results.map(r=>r.status)).toEqual(['fulfilled','fulfilled','rejected','rejected']);
  expect(results[0]).toEqual(results[1]);
  expect(calls).toHaveLength(1);
  expect(pending(db)).toBe(1);
  expect(b.queue.length).toBe(0);
});

test('R2 UUID: при публикации нового Specialist его UUID уже принадлежит созданию', async () => {
  const { createDispatcher } = await import('./mcp-dispatcher');
  const db = openDatabase(':memory:');
  const clientMessageId = crypto.randomUUID();
  const args = {name:'Тест',folder:'/tmp',mode:'follow_up',message:'поручение',clientMessageId};
  let collision = false;
  let veto = false;
  const sessions:Sessions = new Sessions(db, {
    turns:{claude:()=>new Promise(()=>{})},checkModel:async()=>{},onEvent(){},
    onChange() {
      const row = sessions.list().find(s=>s.name===args.name);
      if (!row || collision) return;
      collision=true;
      try { sessions.get(row.id).send('чужой текст', [], { inputFiles: [], clientMessageId }); }
      catch (e) { if (!String(e).includes('использован')) throw e; veto=true; }
    },
  });
  sessions.load('/tmp');
  const dispatcher = createDispatcher(sessions, {listModels:async()=>[]});
  const send = () => dispatcher.execute('send',args);
  const first = await send().then(()=>true,()=>false);
  const replay = await send() as {id:number; queueId:number};
  const item = sessions.get(replay.id).queue.list().find(m=>m.id===replay.queueId);
  expect({collision,veto,first,text:item?.text}).toEqual({collision:true,veto:true,first:true,text:'поручение'});
  expect(pending(db)).toBe(1);
});

test('R2 ACK: две независимые отправки переживают обратный порядок подтверждений', async () => {
  const {create,calls,db} = setup();
  const targets = [await create({parentId:1}),await create({parentId:1})];
  const ids = targets.map(()=>crypto.randomUUID());
  const send = (i:number) => targets[i].sendDelegated('текст','follow_up',ids[i]);
  const first = [send(0),send(1)];
  calls[1].start();
  calls[0].options.onDispatching();
  const restored = setup(db);
  const retry = targets.map((t,i)=>restored.sessions.get(t.id).sendDelegated('текст','follow_up',ids[i]));
  expect(retry.map(r=>r.queueId)).toEqual(first.map(r=>r.queueId));
  expect(retry.map(r=>r.delivery)).toEqual(['uncertain','accepted']);
  restored.sessions.resumePending();
  expect(restored.calls.map(c=>c.text)).toEqual([expect.stringContaining('Secretary перезапустился')]);
});

test('R2 legacy: настоящая миграция без pending_id и call_id не выдумывает связь', async () => {
  const path = '/tmp/legacy-'+crypto.randomUUID();
  const {create,db} = setup(openDatabase(path));
  const target = await create({parentId:1});
  const id = crypto.randomUUID();
  target.sendDelegated('старое','follow_up',id);
  db.run("INSERT INTO voice_operations(key,intent,client_id,target,status) VALUES ('old','test',?,?,'queued')",[id,target.id]);
  db.exec('DROP INDEX operations_by_call; ALTER TABLE voice_operations DROP COLUMN call_id; ALTER TABLE message_receipts DROP COLUMN pending_id');
  db.close();
  const restored = setup(openDatabase(path));
  const t = restored.sessions.get(target.id);
  expect(()=>t.sendDelegated('старое','follow_up',id)).toThrow('Старая квитанция');
  expect(()=>t.sendDelegated('подмена','follow_up',id)).toThrow('уже использован');
  expect(t.queue.list()).toHaveLength(1);
  expect(restored.calls).toHaveLength(0);
  expect(restored.db.query('SELECT pending_id FROM message_receipts').get()).toEqual({pending_id:null});
  expect(restored.db.query('SELECT call_id,status FROM voice_operations').get()).toEqual({call_id:null,status:'uncertain'});
  restored.db.close();
});

test('R2 delete: удаление прерванного Specialist снимает обещание очереди', async () => {
  const {create,db} = setup();
  const target = await create({parentId:1});
  const id = crypto.randomUUID();
  target.sendDelegated('удалить','follow_up',id);
  db.run("INSERT INTO voice_operations(key,intent,client_id,target,status) VALUES ('del','test',?,?,'queued')",[id,target.id]);
  const restored = setup(db);
  restored.sessions.delete(target.id);
  expect(pending(db)).toBe(0);
  expect(db.query('SELECT status FROM voice_operations').get()).toEqual({status:'uncertain'});
});

test('R2 rollback: отказ INSERT не оставляет ложную связь с ребёнком и не отдаёт резерв', async () => {
  const {createDispatcher} = await import('./mcp-dispatcher');
  const {db,sessions,calls} = setup();
  const dispatcher = createDispatcher(sessions, {listModels:async()=>[]});
  const id = crypto.randomUUID();
  const args = {name:'Тест',folder:'/tmp',mode:'follow_up',message:'поручение',clientMessageId:id};
  const send = () => dispatcher.execute('send',args);
  db.exec("CREATE TRIGGER refused BEFORE INSERT ON message_receipts BEGIN SELECT RAISE(ABORT,'cut'); END");
  await expect(send()).rejects.toThrow('неизвестен');
  db.exec('DROP TRIGGER refused');
  expect(pending(db)).toBe(0);
  expect(calls).toHaveLength(0);
  const target = sessions.list().find(s=>s.name==='Тест')!;
  const reservation = db.query('SELECT child_id FROM mcp_creations WHERE id=?').get(id);
  const foreign = () => sessions.get(target.id).send('чужой текст', [], { inputFiles: [], clientMessageId: id });
  let rejected=false;
  try { foreign(); } catch (e) { rejected=String(e).includes('использован'); }
  const replay = await send().then(()=>true,()=>false);
  expect({reservation,rejected,replay,turns:calls.length}).toEqual({
    reservation:{child_id:null},rejected:true,replay:false,turns:0
  });
  expect(sessions.list()).toHaveLength(2);
});

async function restrictedModels(check: () => Promise<void>) {
  const old = process.env.SECRETARY_OPENCODE_MODELS;
  try {
    process.env.SECRETARY_OPENCODE_MODELS = 'retired,allowed';
    await check();
  } finally {
    if (old===undefined) delete process.env.SECRETARY_OPENCODE_MODELS;
    else process.env.SECRETARY_OPENCODE_MODELS = old;
  }
}

test('Policy R2: изменение allowlist сдерживает локальный запуск и сохраняет очередь', () =>
  restrictedModels(async () => {
    const {create,calls,sessions} = setup();
    const target = await create({harness:'opencode',model:'retired'});
    process.env.SECRETARY_OPENCODE_MODELS = 'allowed';
    expect(()=>sessions.sendToSpecialist(target.id,'запрет')).toThrow('недоступны');
    target.send('отложить');
    expect(calls).toHaveLength(0);
    expect(target.queue.list().map(m=>m.text)).toEqual(['отложить']);
  }));

test('Policy R2: смена модели возобновляет отложенное локальное сообщение ровно один раз', () =>
  restrictedModels(async () => {
    const {create,calls,sessions} = setup();
    const target = await create({harness:'opencode',model:'retired'});
    process.env.SECRETARY_OPENCODE_MODELS = 'allowed';
    target.send('задача');
    await sessions.configure(target.id,{harness:'opencode',model:'allowed',reasoning:null});
    expect(calls.map(c=>[c.options.model,c.text])).toEqual([['allowed','задача']]);
    sessions.resumePending();
    expect(calls).toHaveLength(1);
  }));

test('Policy R2: перезапуск с суженным списком не запускает старую модель', () =>
  restrictedModels(async () => {
    const {create,db} = setup();
    const target = await create({harness:'opencode',model:'retired'});
    target.send('ожидает');
    process.env.SECRETARY_OPENCODE_MODELS = 'allowed';
    const restored = setup(db);
    restored.sessions.resumePending();
    expect(restored.calls).toHaveLength(0);
    expect(restored.sessions.get(target.id).queue.list().map(m=>m.text)).toEqual(['ожидает']);
  }));

test('Policy R2: режим без списка и другая платформа сохраняют доступ', () =>
  restrictedModels(async () => {
    const {create,calls} = setup();
    (await create({harness:'codex',model:'any'})).send('другая');
    process.env.SECRETARY_OPENCODE_MODELS=' , ';
    (await create({harness:'opencode',model:'any'})).send('без ограничений');
    expect(calls.map(c=>c.text)).toEqual(['другая','без ограничений']);
  }));

test('#234 поздний MCP не отвечает за владельца на новое уточнение о доме',async()=>{
  const {sessions,calls}=setup();
  const main=sessions.get(1);
  const send=(text:string)=>main.send(text, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: true });
  send('Купить сыр');
  await tick();
  calls[0].start();
  send('Напомни, когда в следующий раз вернусь домой');
  expect(()=>main.geoReminders({op:'apply'})).toThrow();
  expect(main.geoReminders({op:'read'})).toEqual([]);
  send('Купить молоко');
  expect(main.geoReminders({op:'read'})).toMatchObject([{text:'Купить молоко'}]);
  calls[0].end(true);
  await tick();
});

test('Новая папка Specialist создаётся один раз, исчезнувшая не восстанавливается',async()=>{
  const {create,db}=setup(undefined,undefined,undefined,undefined,prepareFolder);
  const root=mkdtempSync(join(homedir(),'folder-'));
  try {
    const folder=join(root,'new','arg');
    const s=await create({folder,parentId:1});
    expect(existsSync(folder)).toBe(true);
    rmSync(folder,{recursive:true});
    await expect(create({folder})).rejects.toThrow('прежней');
    await expect(create({folder:join(folder,'child')})).rejects.toThrow('прежней');
    await expect(create({folder:join(tmpdir(),crypto.randomUUID())})).rejects.toThrow('домашней');
    const restored=setup(db,undefined,undefined,undefined,prepareFolder);
    restored.sessions.get(s.id).send('test');
    expect(existsSync(folder)).toBe(false);
    symlinkSync(tmpdir(),join(root,'link'));
    await expect(create({folder:join(root,'link','escape-'+crypto.randomUUID())})).rejects.toThrow();
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('Новая папка на Node до создания Specialist, отказ без сессии, Worker не создаёт папки',async()=>{
  const paths:string[]=[];
  const {create,sessions}=setup(openDatabase(':memory:'),undefined,turn=>({
    list:()=>[{id:'n',home:'/Users/u',platform:'darwin',online:true,name:'Mac',harnesses:['claude']}],
    turn:()=>turn,
    async prepareFolder(id,folder) {
      paths.push(id+folder);
      if(folder.endsWith('blocked')) throw Error('blocked');
    },
  }));
  const n=sessions.list().length;
  await expect(create({nodeId:'n',folder:'/Users/u/blocked'})).rejects.toThrow('blocked');
  expect(sessions.list()).toHaveLength(n);
  const s=await create({nodeId:'n',folder:'/Users/u/arg',parentId:1});
  await create({parentId:s.id,folder:'/Users/u/worker'});
  s.send('test');
  expect(paths).toEqual(['n/Users/u/blocked','n/Users/u/arg']);
});

test('повтор после потери подтверждения доставляет одну подпись и 20 фото по порядку', async () => {
  const {create, calls} = setup();
  const session = await create();
  const id = crypto.randomUUID();
  const photos = Array.from({length:20}, (_, i) => ({type:'image/jpeg', data:Buffer.from([255,216,255,i]).toString('base64')}));
  expect(() => session.send('лишнее', [...photos, photos[0]])).toThrow('20');
  const send = () => session.send('подпись', photos, { inputFiles: [], clientMessageId: id });
  send();
  calls[0].start();
  send();
  calls[0].answer('готово');
  await tick();
  expect(calls).toHaveLength(1);
  expect(calls[0].text).toBe('подпись');
  expect(calls[0].images).toEqual(photos);
});

test('в активном ходе Owner опережает поручение и серию отчётов, каждый отчёт сохраняется', async () => {
  const {sessions,calls} = setup();
  const s = sessions.get(1);
  s.send('старт');
  calls[0].start();
  const seen:string[] = [];
  calls[0].options.onSteer!(async (text, dispatch) => {
    dispatch();
    seen.push(text);
    return 'accepted';
  });
  const a = s.enqueueReport('A');
  s.sendDelegated('задача','steer');
  s.send('раз', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {steer:true} });
  const b = s.enqueueReport('B');
  s.send('два', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {steer:true} });
  await tick();
  expect(seen).toEqual(['раз','два','задача','A\n\nB']);
  expect(history(s)).toEqual(['user старт','user раз','user два','user задача','user A','user B']);
  for (const item of [a,b]) expect(s.deliveryStatus(item.id)).toBe('accepted');
  expect(calls[0].options.interrupt.aborted).toBe(false);
});

test('без steer фото Owner и следующее сообщение идут перед поручением и отчётом', async () => {
  const {create,calls} = setup();
  const s = await create();
  s.send('старт');
  calls[0].start();
  s.enqueueReport('отчёт');
  s.sendDelegated('задача','steer');
  s.send('фото', [{type:'image/png', data:'iVBORw0KGgo='}], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  s.send('текст', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {steer:true} });
  for (const text of ['фото','текст','задача','отчёт']) {
    calls.at(-1)!.answer('ок');
    await tick();
    expect(calls.at(-1)!.text).toBe(text);
    calls.at(-1)!.start();
  }
});

test('фото и кадры видео по умолчанию попадают в активный ход с поддержкой изображений', async () => {
  const {sessions,calls} = setup();
  const s = sessions.get(1);
  s.send('старт');
  calls[0].start();
  const seen:unknown[] = [];
  calls[0].options.onSteer!(async (text, dispatch, _late, images) => {
    dispatch();
    seen.push([text,images]);
    return 'accepted';
  },true);
  const photo = {type:'image/png', data:'iVBORw0KGgo='};
  const frame = {...photo,video:{seconds:4,time:1}};
  const key = crypto.randomUUID();
  const send = () => s.send('фото', [photo], { inputFiles: [], clientMessageId: key, ownerInput: {} });
  send();
  send();
  s.send('ролик', [frame], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  s.send('уточнение', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  await tick();
  expect(seen).toEqual([['фото',[photo]],['ролик',[frame]],['уточнение',[]]]);
  expect(calls[0].options.interrupt.aborted).toBe(false);
  expect(s.queue.list()).toEqual([]);
});

test('обрыв после передачи группы отчётов оставляет отдельные неопределённые квитанции', async () => {
  const {sessions,calls} = setup();
  const s = sessions.get(1);
  s.send('старт');
  calls[0].start();
  calls[0].options.onSteer!(async (_, dispatch) => {
    dispatch();
    throw Error('EOF');
  });
  const a = s.enqueueReport('A');
  const b = s.enqueueReport('B');
  await tick();
  expect(history(s)).toEqual(['user старт','delivery_uncertain A','delivery_uncertain B']);
  for (const item of [a,b]) expect(s.deliveryStatus(item.id)).toBe('uncertain');
  expect(s.queue.list()).toEqual([]);
});

for (const duringLaunch of [false,true]) test('фото Owner не ждёт повторного запуска отчёта, во время запуска='+duringLaunch, async () => {
  const {sessions,calls} = setup();
  const s = sessions.get(1);
  const report = s.enqueueReport('отчёт');
  const photo = () => s.send('фото', [{type:'image/png',data:'iVBORw0KGgo='}], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  if (duringLaunch) photo();
  calls[0].fail(Error('EAGAIN'));
  await tick();
  const retryAt = s.queue.list().find(m => m.id === report.id)?.retry?.retryAt;
  expect(retryAt).toBeNumber();
  if (!duringLaunch) photo();
  expect(calls[1]?.text).toBe('фото');
  expect(s.queue.list().find(m => m.id === report.id)?.retry?.retryAt).toBe(retryAt);
  calls[1].start();
  calls[1].answer('ок');
  await tick();
  expect(s.queue.list()[0]).toMatchObject({retrying:true,text:'отчёт'});
  s.stop();
});

test('поручение без режима не удерживает уточнение Owner', async () => {
  const {sessions,calls} = setup();
  const s = sessions.get(1);
  s.send('старт');
  calls[0].start();
  const seen:string[] = [];
  calls[0].options.onSteer!(async (text,dispatch) => {
    dispatch();
    seen.push(text);
    return 'accepted';
  });
  const task = s.sendLegacy('поручение');
  s.send('уточнение', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  s.enqueueReport('отчёт');
  await tick();
  expect(seen).toEqual(['уточнение','отчёт']);
  expect(s.deliveryStatus(task!)).toBe('queued');
});

test('подтверждённая диктовка в Specialist опережает поручение без дополнительных прав', async () => {
  const {LiveChat} = await import('./live-chat');
  const {sessions,db,calls,create} = setup();
  const s = await create({parentId:1});
  s.send('старт', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  calls[0].start();
  const seen:string[] = [];
  calls[0].options.onSteer!(async (text,dispatch) => {
    dispatch();
    seen.push(text);
    return 'accepted';
  });
  s.sendDelegated('задача','steer');
  const chat = new LiveChat(sessions, db);
  chat.send('диктовка','ключ',s.id);
  expect(s.queue.list().find(m => m.text === 'диктовка')?.ownerInput).toBe(false);
  await tick();
  chat.send('диктовка','ключ',s.id);
  expect(seen).toEqual(['диктовка']);
  calls[0].answer('личный ответ');
  await tick();
  expect(calls[1].text).toBe('задача');
  expect(calls[0].options.interrupt.aborted).toBe(false);
});

test('личный ответ Specialist с parent_id=1 не попадает в отчёт о поручении, включая перезапуск', async () => {
  const {sessions,create,calls,db} = setup();
  const s = await create({parentId:1});
  sessions.sendToSpecialist(s.id,'поручение',{delegated:true});
  calls[0].start();
  const seen:string[] = [];
  calls[0].options.onSteer!(async (text,dispatch) => { dispatch(); seen.push(text); return 'accepted'; });
  s.send('личное', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  await tick();
  expect(seen).toEqual([]);
  calls[0].answer('итог поручения');
  await tick();
  const personal = calls.find(c=>c.text==='личное')!;
  const report = calls.find(c=>c.text.includes('] итог поручения'))!;
  report.start();
  report.answer('NO_REPLY');
  personal.start();
  await tick();
  const restored = setup(Database.deserialize(db.serialize()));
  restored.sessions.resumePending();
  restored.calls[0].start();
  restored.calls[0].answer('личный ответ');
  await tick();
  expect(restored.calls).toHaveLength(1);
  expect(restored.sessions.chatHistory(1,20).filter(m=>m.kind==='report')).toMatchObject([{text:'итог поручения'}]);
  expect(restored.sessions.chatHistory(s.id,20).at(-1)).toMatchObject({text:'личный ответ'});
});

test.each([false,true])('поздний ACK steer после таймаута и завершения меняет только статус исходного сообщения, фото=%s', async photo=>{
  const saved = harnessTiming.remoteSteerDeadlineMs;
  harnessTiming.remoteSteerDeadlineMs = 20;
  try {
    const {db,sessions,calls}=setup();
    const s=sessions.get(1);
    s.send('занятый ход'); calls[0].start();
    const ack=Promise.withResolvers<'accepted'>();
    let dispatched=0;
    calls[0].options.onSteer!(async (_,dispatch)=>{dispatch();dispatched++;return ack.promise;},true);
    const key=crypto.randomUUID();
    const id=s.send('уточнение', photo ? [{type:'image/png',data:'iVBORw0KGgo='}] : [], { inputFiles: [], clientMessageId: key, ownerInput: {steer:true} });
    await tick();
    calls[0].answer('ответ на первый запрос');
    await Bun.sleep(50);
    expect(s.deliveryStatus(id)).toBe('uncertain');
    const before=chatPage(db,1).messages.find(m=>m.kind==='uncertain');
    expect(before).toMatchObject({hostReceived:true});
    ack.resolve('accepted');
    await tick();
    expect(s.deliveryStatus(id)).toBe('accepted');
    expect(calls.length).toBe(1);
    expect(dispatched).toBe(1);
    expect(history(s)).toEqual(['user занятый ход','delivery_uncertain уточнение']);
    const restored=setup(Database.deserialize(db.serialize()));
    expect(chatPage(restored.db,1).messages.filter(m=>m.cursor===before!.cursor))
      .toMatchObject([{agentReceived:true,clientMessageId:key}]);
    expect(restored.calls).toHaveLength(0);
  } finally { harnessTiming.remoteSteerDeadlineMs=saved; }
});

test('сверка и защищённый повтор в занятом чате не запускают второй ход', async()=>{
  const {receivedMessage}=await import('./message-receipts');
  const {db,sessions,calls}=setup();
  const s=sessions.get(1);
  const key=crypto.randomUUID();
  const send=(text='уточнение')=>s.send(text, [], { inputFiles: [], clientMessageId: key, ownerInput: {steer:true,idempotent:true} });
  s.send('первый'); calls[0].start();
  const ack=Promise.withResolvers<'accepted'>();
  let count=0;
  calls[0].options.onSteer!(async (_,dispatch)=>{dispatch();count++;return ack.promise;});
  expect(receivedMessage(db,1,key)).toBe(false);
  send();
  await tick();
  expect(receivedMessage(db,1,key)).toBe(true);
  expect(receivedMessage(db,2,key)).toBe(false);
  send();
  expect(()=>send('другой текст')).toThrow();
  ack.resolve('accepted');
  await tick();
  calls[0].answer('ответ');
  await tick();
  send();
  expect(count).toBe(1);
  expect(calls).toHaveLength(1);
  expect(history(s)).toEqual(['user первый','user уточнение']);
  db.run('DELETE FROM message_receipts WHERE id=?',[key]);
  expect(receivedMessage(db,1,key)).toBe(true);
});

test('старая очередь Specialist восстанавливает личный маршрут по происхождению текста и фото', async () => {
  const {db,create} = setup();
  const s = await create({parentId:1});
  s.queue.add('поручение',[],false,false,undefined,[],{plainMessage:true,mode:'steer'});
  s.queue.add('текст',[],false,false,undefined,[],{plainMessage:true,ownerInput:true});
  s.queue.add('фото',[{type:'image/png',data:'iVBORw0KGgo='}],false,false,undefined,[],{plainMessage:true});
  db.run("UPDATE pending_messages SET images=json_remove(images,'$.ownerRoute','$.ownerPriority')");
  const restored = setup(db);
  restored.sessions.resumePending();
  for (const [i,text] of ['текст','фото','поручение'].entries()) {
    const call = restored.calls[i];
    expect(call.text).toBe(text);
    call.start();
    call.answer('ответ '+text);
    await tick();
  }
  expect(restored.calls.map(c=>c.text)).toEqual(['текст','фото','поручение',expect.stringContaining('] ответ поручение')]);
});

test('старый active_turns без отдельного маршрута личного чата не разрешает отчёт Secretary', async()=>{
  const {db,create,calls}=setup();
  const s=await create({parentId:1});
  s.send('личная просьба', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  calls[0].start();
  db.run('UPDATE active_turns SET delegated=0 WHERE session_id=?',[s.id]);
  const restored=setup(Database.deserialize(db.serialize()));
  restored.sessions.resumePending();
  restored.calls[0].start();
  restored.calls[0].answer('личный ответ');
  await tick();
  expect(restored.calls).toHaveLength(1);
  expect(restored.sessions.chatHistory(s.id,20).at(-1)).toMatchObject({text:'личный ответ'});
});

test('явный маршрут поручения Secretary сохраняет отчёт Specialist после рестарта', async()=>{
  const {db,sessions,create,calls}=setup();
  const s=await create({parentId:1});
  sessions.sendToSpecialist(s.id,'поручение',{delegated:true});
  calls[0].start();
  const restored=setup(Database.deserialize(db.serialize()));
  restored.sessions.resumePending();
  restored.calls[0].start();
  restored.calls[0].answer('итог');
  await tick();
  expect(restored.calls[1].text).toContain('] итог');
});

for (const parentId of [1,null]) test('личный steer и поручение возобновляют только свой контекст после рестарта, parent='+parentId,async()=>{
  const {db,sessions,create,calls}=setup();
  const s=await create({parentId});
  const owner=(target:Session,text:string)=>target.send(text, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  owner(s,'PRIVATE-A');
  calls[0].start();
  const received:string[]=[];
  calls[0].options.onSteer!(async(text,dispatch)=>{dispatch();received.push(text);return 'accepted';});
  sessions.sendToSpecialist(s.id,'TASK-A',{delegated:true});
  owner(s,'PRIVATE-B');
  await tick();
  expect(received).toEqual(['PRIVATE-B']);
  calls[0].answer('PRIVATE-RESULT');
  await tick();
  expect(calls[1].text).toBe('TASK-A');
  expect(calls[1].options.resumeId).toBeNull();
  calls[1].start();
  calls[0].options.onEvent({type:'result',result:'LATE-PRIVATE'});
  calls[1].answer('TASK-RESULT');
  await tick();
  expect(calls[2].text).toContain('] TASK-RESULT');
  calls[2].start();
  calls[2].answer('NO_REPLY');
  await tick();
  const next=setup(Database.deserialize(db.serialize()));
  const restored=next.sessions.get(s.id);
  owner(restored,'PRIVATE-C');
  expect(next.calls[0].options.resumeId).toBe('thread-1');
  next.calls[0].start();
  next.calls[0].answer('PRIVATE-END');
  await tick();
  next.sessions.sendToSpecialist(s.id,'TASK-B',{delegated:true});
  expect(next.calls[1].options.resumeId).toBe('thread-2');
  expect(next.calls[1].text).toBe('TASK-B');
  expect(next.sessions.chatHistory(1,30).filter(m=>m.kind==='report').map(m=>m.text)).toEqual(['TASK-RESULT']);
});

test('OpenCode после рестарта получает только историю текущего поручения',async()=>{
  const {db,sessions,create,calls}=setup();
  const s=await create({parentId:1,harness:'opencode'});
  s.send('PRIVATE', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  calls[0].start();
  calls[0].answer('PRIVATE-RESULT');
  await tick();
  sessions.sendToSpecialist(s.id,'TASK-INPUT',{delegated:true});
  calls[1].start();
  const next=setup(Database.deserialize(db.serialize()));
  next.sessions.resumePending();
  expect(next.calls[0].text).toContain('TASK-INPUT');
  expect(next.calls[0].text).not.toContain('PRIVATE');
});

test('устаревший checkpoint Worker без адресата не передаёт ответ родителю',async()=>{
  const {db,create,calls}=setup();
  const parent=await create();
  const s=await create({parentId:parent.id});
  s.send('PRIVATE', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  calls[0].start();
  db.run('UPDATE active_turns SET delegated=0,explicit_parent=0 WHERE session_id=?',[s.id]);
  const next=setup(Database.deserialize(db.serialize()));
  next.sessions.resumePending();
  next.calls[0].start();
  next.calls[0].answer('PRIVATE-ANSWER');
  await tick();
  expect(next.calls).toHaveLength(1);
});

test('новое поручение Worker не возобновляет старый контекст без маршрута', async()=>{
  const {db,create}=setup();
  const parent=await create();
  const worker=await create({parentId:parent.id});
  db.run("UPDATE sessions SET harness_session_id='unclassified' WHERE id=?",[worker.id]);
  worker.emit({type:'user',message:{role:'user',content:'PRIVATE-LEGACY'}});
  const next=setup(Database.deserialize(db.serialize()));
  next.sessions.get(worker.id).sendLegacy('TASK-NEW');
  expect(next.calls[0].options.resumeId).toBeNull();
  expect(next.calls[0].text).toBe('TASK-NEW');
});

test('сжатие личного контекста и поздний файл не попадают в сырой отчёт',async()=>{
  const {create,calls}=setup();
  const s=await create({parentId:1});
  s.send('PRIVATE', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  calls[0].start();
  const origin=s.personalChat;
  calls[0].answer('PRIVATE-END');
  await tick();
  s.showFiles([], 'PRIVATE-FILE',origin);
  const compact=s.compact();
  calls[1].start();
  calls[1].options.onEvent({type:'system',subtype:'compact_boundary',text:'PRIVATE-COMPACT'});
  calls[1].end(true);
  await compact;
  expect(JSON.stringify(s.events())).toContain('PRIVATE-COMPACT');
  expect(JSON.stringify(s.eventsForMcp(100,0))).not.toContain('PRIVATE');
});

test('Знания специалиста доступны в чате один раз, с привязанным источником и штатным возвратом', async () => {
  const { grantKnowledge, publishKnowledge } = await import('./knowledge');
  const {db,sessions,create,calls} = setup();
  const mentor = await create({name:'Ментор'});
  const main = sessions.get(1);
  const question = 'Какая у меня завтра тренировка?';
  const peer = ()=>{};
  const ask = (text:string,id=crypto.randomUUID()) =>
    main.send(text, [], { inputFiles: [], clientMessageId: id, ownerInput: {steer:true,peer} });
  const day = new Date(Date.now()+86400000).toISOString().slice(0,10);
  const answer = 'Разминка 10 минут.\n\nТри подхода по 12 приседаний, отдых 60 секунд.\n\nЗаминка 5 минут.';
  grantKnowledge(db,mentor.id,'plan','UTC',[question]);
  publishKnowledge(db,mentor.id,{key:'plan',expected:0,entries:[{day,answer,source:'Правка от тренера'}],
    validUntil:new Date(Date.now()+60000).toISOString()});
  sessions.setFastMode(true);
  const id = crypto.randomUUID();
  ask(question,id);
  ask(question,id);
  ask('Откуда ты это знаешь?');
  const messages = chatPage(db,1).messages;
  expect(messages).toHaveLength(4);
  expect(messages[1].text).toContain(answer);
  for (const index of [1,3]) {
    expect(messages[index].text).toContain('Правка от тренера');
    expect(messages[index].text).toContain(day);
    expect(messages[index].text).toContain('Ментор');
  }
  expect(replies(db,0).items).toHaveLength(2);
  expect(main.eventsForMcp(10,0)).toEqual([]);
  expect(chatTranscript(db,1)).toBe('');
  expect(recall(db,1,'приседаний')).toEqual([]);
  expect(calls).toHaveLength(0);
  sessions.setFastMode(false);
  ask(question);
  expect(calls).toHaveLength(1);
  expect(calls[0].text).toBe(question);
  calls[0].start(); calls[0].answer('Обычный ответ'); await tick();
  sessions.setFastMode(true);
  ask('Откуда ты это знаешь?');
  expect(calls).toHaveLength(2);
});

test('Отсутствие публикации передаёт вопрос обычному Secretary один раз с адресом специалиста', async () => {
  const {grantKnowledge} = await import('./knowledge');
  const {db,sessions,create,calls} = setup();
  const specialist = await create();
  const question = 'Что завтра в календаре?';
  grantKnowledge(db,specialist.id,'agenda','UTC',[question]);
  sessions.setFastMode(true);
  const id = crypto.randomUUID();
  for (let i=0;i<2;i++) sessions.get(1).send(question, [], { inputFiles: [], clientMessageId: id, ownerInput: true });
  expect(calls).toHaveLength(1);
  expect(calls[0].text).toBe(question);
  expect(calls[0].options.systemPrompt).toContain('№'+specialist.id);
  calls[0].start(); calls[0].answer('Обычный ответ'); await tick();
  expect(pending(db)).toBe(0);
});

test('Датированные ответы изолированы по соединению и не попадают в обычный маршрут',async()=>{
  const {grantDataset,publishKnowledge}=await import('./knowledge');
  const {db,sessions,create,calls}=setup();
  const specialist=await create();
  const chat=sessions.get(1);
  const a=()=>{},b=()=>{};
  const send=(peer:()=>void,text:string)=>{
    const uuid=crypto.randomUUID();
    for(let i=0;i<2;i++) chat.send(text, [], { inputFiles: [], clientMessageId: uuid, ownerInput: {peer} });
  };
  grantDataset(db,specialist.id,'trip','UTC',['поездка']);
  publishKnowledge(db,specialist.id,{key:'trip',expected:0,validUntil:new Date(Date.now()+60000).toISOString(),
    entries:[{day:new Date().toISOString().slice(0,10),answer:'Секретные заметки',source:'Локальный блокнот'}]});
  sessions.setFastMode(true);
  send(a,'Покажи поездки на сегодня');
  send(a,'Какой источник?');
  expect(calls).toHaveLength(0);
  send(b,'Какой источник?');
  expect(calls).toHaveLength(1);
  expect(calls[0].text).toBe('Какой источник?');
  expect(calls[0].options.systemPrompt ?? '').not.toContain('блокнот');
  calls[0].start();calls[0].answer('Уточните вопрос');await tick();
  send(a,'А сегодня?');
  expect(calls).toHaveLength(2);
  calls[1].start();calls[1].answer('Уточните вопрос');await tick();
  send(a,'Какие поездки сегодня?');
  sessions.setFastMode(false);
  sessions.setFastMode(true);
  send(a,'Откуда?');
  expect(calls).toHaveLength(3);
  expect(chatTranscript(db,1)).not.toContain('блокнот');
});

test('Android v4: чужая вкладка, повтор сообщения, старое согласие и steer не дают доступа', async () => {
  const {sessions,calls,db} = setup();
  const main = sessions.get(1);
  const android = new AndroidActions();
  main.androidActions = android;
  const events:object[] = [];
  const phone = (event:object) => events.push(event);
  const tab = (_:object) => {};
  const register = () => android.register(phone,[],4,true)!.registration;
  const send = (peer:typeof tab,androidRegistration:string,id=crypto.randomUUID()) =>
    main.send('Проверь каталог', [], { inputFiles: [], clientMessageId: id, ownerInput: {peer,androidRegistration,steer:true} });
  const mcp = dispatcherFor(sessions,1,{android},{reauthorize() {}});
  const info = () => mcp.execute('android_action',{action:'capabilities'});
  const old = register();
  const lost = crypto.randomUUID();
  send(tab,old,lost);
  calls[0].start();
  expect(await info()).toMatchObject({available:false,installed:[]});
  calls[0].answer('Нет доступа');
  await tick();
  const registration = register();
  send(phone,registration,lost);
  expect(calls).toHaveLength(1);
  send(phone,old);
  calls[1].start();
  expect(await info()).not.toHaveProperty('allApps');
  calls[1].answer('Нет доступа');
  await tick();
  send(phone,registration);
  calls[2].start();
  expect(await info()).toMatchObject({available:true,allApps:true,installed:[],registration});
  calls[2].options.onSteer!(async (_,dispatch) => { dispatch(); return 'accepted'; });
  send(phone,registration);
  expect(events).toEqual([{type:'android_revoke',registration}]);
  await tick();
  expect(await info()).not.toHaveProperty('allApps');
  calls[2].answer('Готово');
  await tick();
  db.close();
});

for (const urgent of [true,false]) test('#585 старый immediate без признаков происхождения остаётся личным, urgent='+urgent,async()=>{
  const {db,create}=setup();
  const s=await create({parentId:1});
  db.run('INSERT INTO pending_messages(session_id,urgent,text,images,launch_failures) VALUES (?,?,?,?,0)',
    [s.id,Number(urgent),'PRIVATE',JSON.stringify({images:[],files:[],plainMessage:true})]);
  const next=setup(db);
  next.sessions.resumePending();
  next.calls[0].start();
  next.calls[0].answer('PRIVATE-RESULT');
  await tick();
  expect(next.calls).toHaveLength(1);
  expect(next.sessions.chatHistory(s.id,10,false)).toEqual([]);
});

test('#585 личное поручение через группу возвращается к владельцу после рестарта', async()=>{
  const {db,create,sessions,calls}=setup();
  const specialist=await create({parentId:1});
  const lead=await create({parentId:specialist.id,groupLead:true});
  const worker=await create({parentId:lead.id});
  const send=(caller:number,id:number,message:string)=>dispatcherFor(sessions,caller,{},{reauthorize(){}})
    .execute('send',{id,message,mode:'follow_up',clientMessageId:crypto.randomUUID()});
  specialist.send('PRIVATE', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  calls[0].start();
  await send(specialist.id,lead.id,'PRIVATE-LEAD');
  calls[1].start();
  await send(lead.id,worker.id,'PRIVATE-WORKER');
  calls[2].start();
  calls[0].answer('NO_REPLY');
  calls[1].answer('NO_REPLY');
  await tick();
  const next=setup(Database.deserialize(db.serialize()));
  next.sessions.resumePending();
  const resumed=next.calls[0];
  expect(resumed.options.resumeId).toBe('thread-3');
  resumed.start();
  resumed.answer('PRIVATE-WORKER-RESULT');
  await tick();
  expect(next.calls[1].text).toContain('] PRIVATE-WORKER-RESULT');
  next.calls[1].start();
  next.calls[1].answer('PRIVATE-LEAD-RESULT');
  await tick();
  expect(next.calls[2].text).toContain('] PRIVATE-LEAD-RESULT');
  expect(next.calls[2].options.resumeId).toBe('thread-1');
  next.calls[2].start();
  next.calls[2].answer('PRIVATE-RESULT');
  await tick();
  expect(next.calls).toHaveLength(3);
  for(const s of [specialist,lead,worker]) expect(next.sessions.chatHistory(s.id,30,false)).toEqual([]);
});

test('#585 личный отчёт не попадает через steer в поручение Secretary, Worker не переиспользует личный поток',async()=>{
  const {create,sessions,calls}=setup();
  const s=await create({parentId:1});
  s.send('PRIVATE', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  calls[0].start();
  const mcp=dispatcherFor(sessions,s.id,{},{reauthorize(){}});
  const worker=await mcp.execute('send',{name:'worker',message:'PRIVATE-WORK'}) as {id:number};
  calls[1].start();
  calls[0].answer('NO_REPLY');
  await tick();
  sessions.sendToSpecialist(s.id,'TASK',{delegated:true});
  calls[2].start();
  const steered:string[]=[];
  calls[2].options.onSteer!(async(text,dispatch)=>{dispatch();steered.push(text);return 'accepted';});
  calls[1].answer('PRIVATE-WORK-RESULT');
  await tick();
  expect(steered).toEqual([]);
  for (const raw of [false,true]) expect(JSON.stringify(await mcp.execute('read',{id:worker.id,raw}))).not.toContain('PRIVATE');
  await mcp.execute('send',{id:worker.id,message:'TASK-WORK'});
  expect(calls[3].options.resumeId).toBeNull();
  expect(calls[3].text).toBe('TASK-WORK');
  calls[3].start();
  calls[3].answer('TASK-WORK-RESULT');
  await tick();
  expect(steered.join('')).not.toContain('PRIVATE');
  calls[2].answer('TASK-RESULT');
  await tick();
  const personal=calls.find(c=>c.text.includes('] PRIVATE-WORK-RESULT'))!;
  expect(personal.options.resumeId).toBe('thread-1');
  expect(personal.text).not.toContain('TASK');
  personal.start();
  for (const raw of [false,true]) {
    const history=JSON.stringify(await mcp.execute('read',{id:worker.id,raw}));
    expect(history).toContain('PRIVATE-WORK-RESULT');
    expect(history).not.toContain('TASK');
  }
  personal.answer('PRIVATE-RESULT');
  await tick();
  expect(calls.filter(c=>c.text.includes('] TASK-RESULT'))).toHaveLength(1);
  expect(calls.some(c=>c.text.includes('] PRIVATE-RESULT'))).toBe(false);
});

test('#585 личный отчёт переживает рестарт outbox и очереди',async()=>{
  const {db,create,sessions,calls}=setup();
  const s=await create({parentId:1});
  const w=await create({parentId:s.id});
  s.send('PRIVATE', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  calls[0].start();
  await dispatcherFor(sessions,s.id,{},{reauthorize(){}}).execute('send',{id:w.id,message:'PRIVATE-WORK'});
  calls[1].start();
  calls[0].answer('NO_REPLY');
  await tick();
  calls[1].options.onEvent({type:'result',result:'PRIVATE-WORK-RESULT'});
  const restored=setup(Database.deserialize(db.serialize()));
  expect(restored.sessions.get(s.id).queue.length).toBe(1);
  const next=setup(Database.deserialize(restored.db.serialize()));
  next.sessions.resumePending();
  expect(next.calls[0].text).toContain('] PRIVATE-WORK-RESULT');
  expect(next.calls[0].options.resumeId).toBe('thread-1');
  next.calls[0].start();
  next.calls[0].answer('PRIVATE-RESULT');
  await tick();
  expect(next.calls).toHaveLength(1);
});

test('#585 неразмеченные история, очередь и отчёт до миграции не дают права на пересылку',async()=>{
  const {db,create}=setup();
  const s=await create({parentId:1});
  const w=await create({parentId:s.id});
  s.emit({type:'user',message:{role:'user',content:'UNKNOWN'}});
  db.run("INSERT INTO pending_messages(session_id,urgent,text,images,launch_failures) VALUES (?,1,'OLD','[]',0)",[s.id]);
  db.run("INSERT INTO pending_reports(id,child_id,parent_id,text) VALUES ('old',?,?,?)",[w.id,s.id,'OLD-REPORT']);
  const next=setup(db);
  next.sessions.resumePending();
  for(const [index,text] of ['OLD','OLD-REPORT'].entries()){
    const call=next.calls[index];
    expect(call.text).toBe(text);
    call.start();
    call.answer('PRIVATE-RESULT');
    await tick();
  }
  expect(next.calls).toHaveLength(2);
  expect(next.sessions.chatHistory(s.id,30,false)).toEqual([]);
  expect(next.sessions.get(s.id).eventsForMcp(30,0)).toEqual([]);
  expect(next.sessions.chatHistory(s.id,30).some(m=>m.text==='UNKNOWN')).toBe(true);
});

for (const stage of ['waiting','dispatched','accepted'] as const) test('стоп ответа сохраняет A и отдельный B · '+stage,async()=>{
  const {db,sessions,calls}=setup();
  const s=sessions.get(1);
  const a=crypto.randomUUID(), b=crypto.randomUUID();
  const send=(text:string,id:string)=>s.send(text, [], { inputFiles: [], clientMessageId: id, ownerInput: {peer:()=>{},steer:true} });
  send('A',a);
  const first=calls[0];
  first.options.onSessionId('test-A');
  if(stage!=='waiting') first.options.onDispatching();
  if(stage==='accepted') first.options.onAccepted();
  expect(s.interrupt('red')).toBe(true);
  expect(first.options.interrupt.aborted).toBe(stage!=='waiting');
  send('B',b);
  send('A',a); send('B',b);
  if(stage==='waiting') first.options.onDispatching();
  if(stage!=='accepted') first.options.onAccepted();
  expect(first.options.interrupt.aborted).toBe(true);
  expect(db.query('SELECT * FROM active_turns').all()).toHaveLength(0);
  first.answer('поздний ответ A'); await tick();
  expect(calls.map(c=>c.text)).toEqual(['A','B']);
  expect(calls[1].options.interrupt.aborted).toBe(false);
  calls[1].start(); calls[1].answer('ответ B'); await tick();
  expect(history(s)).toEqual(['user A','user B']);
  expect(JSON.stringify(s.events())).not.toContain('поздний ответ A');
  expect(JSON.stringify(s.events())).toContain('ответ B');
  expect(pending(db)).toBe(0);
});

test('стоп ответа сохраняется после перезапуска до отправки',async()=>{
  const {db,sessions}=setup();
  sessions.get(1).send('A', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer:()=>{}} });
  sessions.get(1).interrupt('red');
  const next=setup(db);
  next.sessions.resumePending();
  await tick();
  expect(next.calls.map(c=>c.text)).toEqual(['A']);
  next.calls[0].start();
  expect(next.calls[0].options.interrupt.aborted).toBe(true);
  next.calls[0].end(false);await tick();
  expect(history(next.sessions.get(1))).toEqual(['user A']);
});

test('явная остановка отправки отменяет A даже после стопа ответа',async()=>{
  const {db,sessions,calls}=setup();
  const s=sessions.get(1);
  s.send('A', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer:()=>{}} });
  s.interrupt('red'); s.stop();
  expect(calls[0].options.stop.aborted).toBe(true);
  calls[0].end(false); await tick();
  expect(history(s)).toEqual(['cancelled A']);
  expect(pending(db)).toBe(0);
});

test('стоп ответа сохраняет A во время проверки маршрута', async () => {
  const {sessions,calls}=setup();
  const s=sessions.get(1);
  const gate=Promise.withResolvers<null>();
  Object.assign(s,{switches:{pending:()=>null,source:()=>undefined,requiresRoute:()=>true,check:()=>gate.promise}});
  s.send('A', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer:()=>{},steer:true} });
  expect(calls).toHaveLength(0);
  expect(s.interrupt('red')).toBe(true);
  Object.assign(s,{switches:undefined});
  s.send('B', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer:()=>{},steer:true} });
  gate.resolve(null);
  calls[0].start();
  expect(calls[0].options.interrupt.aborted).toBe(true);
  calls[0].end(false); await tick();
  expect(calls.map(c=>c.text)).toEqual(['A','B']);
  calls[1].start(); calls[1].end(true); await tick();
  expect(history(s)).toEqual(['user A','user B']);
});

test('стоп ответа сохраняет неопределённость при потере ACK без повтора A', async () => {
  const {sessions,calls}=setup();
  const s=sessions.get(1);
  const a=crypto.randomUUID();
  const send=(text:string,id:string)=>s.send(text, [], { inputFiles: [], clientMessageId: id, ownerInput: {peer:()=>{},steer:true} });
  send('A',a);
  s.interrupt('red');
  send('B',crypto.randomUUID());
  calls[0].options.onSessionId('test-A');
  calls[0].options.onDispatching();
  await tick();
  expect(calls[0].options.interrupt.aborted).toBe(true);
  calls[0].end(false); await tick();
  send('A',a);
  expect(calls.map(c=>c.text)).toEqual(['A','B']);
  calls[1].start(); calls[1].end(true); await tick();
  expect(history(s)).toEqual(['delivery_uncertain A','user B']);
});

test('повтор остановки A не прерывает B даже после восстановления Session',async()=>{
  const {db,sessions,calls}=setup();
  const s=sessions.get(1);
  s.send('A');calls[0].start();
  expect(s.interrupt('stop-A')).toBe(true);
  calls[0].end(false);await tick();
  s.send('B');calls[1].start();
  expect(s.interrupt('stop-A')).toBe(false);
  expect(calls[1].options.interrupt.aborted).toBe(false);
  calls[1].answer('ответ B');await tick();
  const recovered=setup(db);
  const reopened=recovered.sessions.get(1);
  reopened.send('C');recovered.calls[0].start();
  expect(reopened.interrupt('stop-A')).toBe(false);
  expect(recovered.calls[0].options.interrupt.aborted).toBe(false);
  recovered.calls[0].answer('ответ C');await tick();
});

test('стоп ответа ограничивает зависание до передачи A и сохраняет порядок A B',async()=>{
  const saved=harnessTiming.interruptDeadlineMs;
  harnessTiming.interruptDeadlineMs=40;
  const {db,sessions,calls}=setup();
  const s=sessions.get(1);
  try {
    const send=(text:string)=>s.send(text, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer:()=>{},steer:true} });
    send('A');
    const hung=calls[0];
    hung.options.stop.addEventListener('abort',()=>hung.end(false),{once:true});
    expect(s.interrupt('stop-A')).toBe(true);
    send('B');
    for (let i=0; i<100 && calls.length<2; i++) await Bun.sleep(5);
    expect(hung.options.stop.aborted).toBe(true);
    expect(()=>hung.options.onDispatching()).toThrow();
    expect(calls.map(c=>c.text)).toEqual(['A','A']);
    calls[1].start();calls[1].end(false);await tick();
    expect(calls[2].text).toBe('B');
    calls[2].start();calls[2].answer('ответ B');await tick();
    expect(history(s)).toEqual(['user A','user B']);
    expect(pending(db)).toBe(0);
  } finally {harnessTiming.interruptDeadlineMs=saved;s.stop()}
});

test('стоп ответа при исчерпанном бюджете запусков явно завершает недоставку A и освобождает B',async()=>{
  const saved=harnessTiming.interruptDeadlineMs;
  harnessTiming.interruptDeadlineMs=40;
  const {db,sessions,calls}=setup();
  const s=sessions.get(1);
  try {
    const send=(text:string)=>s.send(text, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer:()=>{},steer:true} });
    send('A');
    db.run("UPDATE pending_messages SET images=json_set(images,'$.launchCount',3)");
    calls[0].options.stop.addEventListener('abort',()=>calls[0].end(false),{once:true});
    s.interrupt('stop-A');
    send('B');
    for(let i=0;i<100 && calls.length<2;i++) await Bun.sleep(5);
    expect(calls.map(c=>c.text)).toEqual(['A','B']);
    expect(s.events().some(e=>e.type==='error' && e.message.includes('не отправлено'))).toBe(true);
    calls[1].start();calls[1].answer('ответ B');await tick();
    expect(history(s)).toEqual(['cancelled A','user B']);
    expect(pending(db)).toBe(0);
  } finally {harnessTiming.interruptDeadlineMs=saved;s.stop()}
});

test('Чистый чат — адресный ответ, вложение и отказ без подстановки внутреннего финала', async () => {
  const {db,sessions,calls} = setup();
  sessions.setExperimentalMode(true);
  const main = sessions.get(1);
  const send = (text:string) => main.send(text, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: true });
  const page = () => chatPage(db,1,undefined,undefined,true).messages;
  send('Покажи файл');
  expect(calls[0].options.systemPrompt).toContain('Включён чистый чат');
  expect(calls[0].options.onPreview).toBeUndefined();
  calls[0].start();
  calls[0].options.onEvent(codexMessage('комментарий','commentary'));
  main.replyToUser('Готово');
  main.replyToUser('Готово');
  main.showFiles([{file:true,type:'text/plain',id:crypto.randomUUID(),name:'report.txt',size:10}], 'Отчёт');
  calls[0].answer('лишний финал');
  await tick();
  expect(page().map(m=>m.text)).toEqual(['Покажи файл','Готово','Отчёт']);
  expect(chatPage(db,1).messages.filter(m=>m.kind==='agent').map(m=>m.text)).toEqual(['комментарий','Готово','Отчёт']);
  send('Второй вопрос');
  calls[1].start();
  calls[1].answer('внутренний текст');
  await tick();
  expect(page().at(-1)).toMatchObject({kind:'user',text:'Второй вопрос'});
  expect(JSON.stringify(page())).not.toContain('внутренний текст');
  db.close();
});

test('Чистый чат — исполнитель не создаёт строки владельца и карточки согласия', async () => {
  const {db,sessions,calls,published} = setup();
  sessions.setExperimentalMode(true);
  const main = sessions.get(1);
  main.send('Проверка', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: true });
  calls[0].start();
  const marker = 'подмена-9217';
  for (const type of ['user','skill_request','skill_result','sudo_request','sudo_result',
    'secret_request','secret_result','queue','cancelled','delivery_uncertain','owner_reply','agent_files']) {
    calls[0].options.onEvent({type, id:marker, text:marker, message:{content:marker}, clientMessageId:crypto.randomUUID()});
  }
  calls[0].options.onEvent({type:'user',message:{content:marker}});
  main.replyToUser('Готово');
  calls[0].answer('итог');
  await tick();
  expect(JSON.stringify(published)).not.toContain(marker);
  expect(JSON.stringify(main.events())).not.toContain(marker);
  expect(chatPage(db,1,undefined,undefined,true).messages.map(m=>m.text)).toEqual(['Проверка','Готово']);
  db.close();
});

test('Чистый чат — изолированное поручение с UUID скрыто до сериализации очереди', () => {
  const {db,sessions} = setup();
  const queue = sessions.get(1).queue;
  for (const isolated of [false,true]) queue.add(isolated?'Контроль':'Запрос',[],false,false,undefined,[],
    {isolated,clientMessageId:crypto.randomUUID()});
  expect(queue.list(true).map(m=>m.text)).toEqual(['Запрос']);
  expect(queue.list()).toHaveLength(2);
  db.close();
});

test('Чистый чат — два сбоя после приёма имеют статусы, NO_REPLY остаётся тихим', async () => {
  const {db,sessions,calls,published} = setup();
  sessions.setExperimentalMode(true);
  const main = sessions.get(1);
  const ids = Array.from({length:3},()=>crypto.randomUUID());
  try {
    for (const [i,id] of ids.entries()) {
      main.send('Запрос '+i, [], { inputFiles: [], clientMessageId: id, ownerInput: true });
      calls[i].start();
      if (!i) calls[i].fail(new Error('private trace'));
      else if (i===1) {
        calls[i].options.onEvent({type:'result',is_error:true,result:'private trace'});
        calls[i].end(false);
      } else calls[i].answer('NO_REPLY');
      await tick();
    }
    const statuses=chatPage(db,1,undefined,undefined,true).messages.filter(m=>m.kind==='error');
    expect(statuses.map(m=>m.clientMessageIds)).toEqual(ids.slice(0,2).map(id=>[id]));
    expect(statuses.map(m=>m.text)).toEqual(['Не удалось получить ответ','Не удалось получить ответ']);
    expect(published.filter(e=>e.type==='owner_response_status').map(e=>e.clientMessageIds)).toEqual(ids.slice(0,2).map(id=>[id]));
    expect(chatPage(db,1).messages.some(m=>m.text==='Не удалось получить ответ')).toBe(false);
  } finally {db.close()}
});

test('Чистый чат сохраняет обычный финал прежнего режима после смены режима и рестарта', async () => {
  const dir=mkdtempSync(join(tmpdir(),'standard-final-'));
  const path=join(dir,'test.sqlite');
  const {db,sessions,calls}=setup(openDatabase(path));
  try {
    sessions.get(1).send('Вопрос', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: true });
    calls[0].start();
    calls[0].answer('Прежний финал');
    await tick();
    sessions.setExperimentalMode(true);
    const page=(d:Database)=>chatPage(d,1,undefined,undefined,true).messages.map(m=>m.text);
    expect(page(db)).toEqual(['Вопрос','Прежний финал']);
    sessions.setExperimentalMode(false);
    expect(chatPage(db,1).messages.map(m=>m.text)).toContain('Прежний финал');
    sessions.setExperimentalMode(true);
    db.close();
    const restarted=openDatabase(path);
    try {expect(page(restarted)).toEqual(['Вопрос','Прежний финал']);
      expect(chatPage(restarted,1).messages.map(m=>m.text)).toContain('Прежний финал');}
    finally {restarted.close()}
  } finally {db.close();rmSync(dir,{recursive:true,force:true})}
});

test('Чистый чат — служебные события Host нельзя отправить из исполнителя', async () => {
  const {db,sessions,calls,published}=setup();
  sessions.setExperimentalMode(true);
  const main=sessions.get(1);
  try {
    main.send('Проверка');
    calls[0].start();
    for (const type of ['draftChanged','speech_start','speech_end','speech_event','status','html_document','interrupt_result','agent_preview','owner_response_status'])
      calls[0].options.onEvent({type,text:'поддельный черновик',revision:80});
    calls[0].answer('NO_REPLY');
    await tick();
    expect(JSON.stringify(published)).not.toContain('поддельный черновик');
    expect(JSON.stringify(main.events())).not.toContain('поддельный черновик');
  } finally {db.close()}
});

test('Чистый чат — из смешанного сообщения Claude в журнал попадают только результаты инструментов', async () => {
  const {db,sessions,calls}=setup();
  sessions.setExperimentalMode(true);
  const main=sessions.get(1);
  try {
    main.send('Запрос');
    calls[0].start();
    const results=['one','two'].map(tool_use_id=>({type:'tool_result',tool_use_id,content:'ok'}));
    calls[0].options.onEvent({type:'user',message:{content:[results[0],{type:'text',text:'ложная реплика'},results[1]]}});
    calls[0].answer('NO_REPLY');
    await tick();
    expect(main.events().some(e=>e.type==='user' && JSON.stringify(e.message.content)===JSON.stringify(results))).toBeTrue();
    expect(JSON.stringify(main.events())).not.toContain('ложная реплика');
    expect(chatPage(db,1,undefined,undefined,true).messages.map(m=>m.text)).toEqual(['Запрос']);
  } finally {db.close()}
});

for (const outcome of ['crash','empty','fallback']) test('Чистый чат — статус включает принятые steer до последнего ACK: '+outcome,async()=>{
  const {db,sessions,calls}=setup();
  sessions.setExperimentalMode(true);
  const main=sessions.get(1);
  const ids=Array.from({length:4},()=>crypto.randomUUID());
  const send=(i:number)=>main.send('Запрос '+i, [], { inputFiles: [], clientMessageId: ids[i], ownerInput: {steer:true} });
  const ack=Promise.withResolvers<'accepted'>();
  const received:string[]=[];
  try {
    send(0);
    calls[0].start();
    calls[0].options.onSteer!(async(text,dispatch)=>{
      dispatch();
      received.push(text);
      return received.length===1?'accepted':ack.promise;
    });
    send(1);send(2);send(3);
    await tick();
    expect(received).toEqual(['Запрос 1','Запрос 2']);
    if(outcome==='crash')calls[0].fail();
    else calls[0].answer(outcome==='empty'?'NO_REPLY':'служебный итог');
    await tick();
    ack.resolve('accepted');
    await tick();
    const statuses=chatPage(db,1,undefined,undefined,true).messages.filter(m=>m.kind==='error');
    expect(statuses.map(m=>m.clientMessageIds)).toEqual(outcome==='crash' ? [ids.slice(0,3)] : []);
    expect(received).toHaveLength(2);
    if(calls[1]){calls[1].start();main.replyToUser('Ответ');calls[1].answer('итог');await tick()}
  } finally {db.close()}
});

for (const stage of ['waiting','dispatched','accepted'] as const) test('Чистый чат — повтор стопа сохраняет A и отдельный B · '+stage,async()=>{
  const {db,sessions,calls}=setup();
  sessions.setExperimentalMode(true);
  const s=sessions.get(1);
  const a=crypto.randomUUID(), b=crypto.randomUUID();
  const send=(text:string,id:string)=>s.send(text, [], { inputFiles: [], clientMessageId: id, ownerInput: {peer:()=>{},steer:true} });
  send('A',a);
  const first=calls[0];
  first.options.onSessionId('test-A');
  if(stage!=='waiting') first.options.onDispatching();
  if(stage==='accepted') first.options.onAccepted();
  expect(s.interrupt('red')).toBe(true);
  expect(first.options.interrupt.aborted).toBe(stage!=='waiting');
  send('B',b);
  send('A',a); send('B',b);
  if(stage==='waiting') first.options.onDispatching();
  if(stage!=='accepted') first.options.onAccepted();
  expect(first.options.interrupt.aborted).toBe(true);
  expect(db.query('SELECT * FROM active_turns').all()).toHaveLength(0);
  first.answer('поздний ответ A'); await tick();
  expect(calls.map(c=>c.text)).toEqual(['A','B']);
  expect(calls[1].options.interrupt.aborted).toBe(false);
  calls[1].start();
  expect(s.interrupt('red')).toBe(false);
  expect(calls[1].options.interrupt.aborted).toBe(false);
  s.replyToUser('ответ B');
  calls[1].answer('внутренний финал B'); await tick();
  expect(chatPage(db,1,undefined,undefined,true).messages.map(m=>m.text)).toEqual(['A','B','ответ B']);
  expect(history(s)).toEqual(['user A','user B']);
  expect(JSON.stringify(s.events())).not.toContain('поздний ответ A');
  expect(JSON.stringify(s.events())).toContain('ответ B');
  expect(pending(db)).toBe(0);
});

test('Чистый чат — делегирование с NO_REPLY и старые служебные статусы не становятся ошибками',async()=>{
  const {db,sessions,calls,published}=setup();
  sessions.setExperimentalMode(true);
  const main=sessions.get(1),id=crypto.randomUUID();
  main.send('Проверь', [], { inputFiles: [], clientMessageId: id, ownerInput: true });
  calls[0].start();
  main.beginDelegation();
  main.delegationRecorder()!(2,'dispatching',9778);
  calls[0].answer('NO_REPLY');
  await tick();
  expect(published.some(e=>e.type==='owner_response_status')).toBeFalse();
  writeEvent(db,1,{type:'owner_response_status',clientMessageIds:[id],failed:false});
  writeEvent(db,1,{type:'owner_reply',replySource:'fallback',text:'внутренний итог',clientMessageIds:[id]});
  expect(chatPage(db,1,undefined,undefined,true).messages.map(m=>m.text)).toEqual(['Проверь']);
  db.close();
});

for (const restart of [false,true]) test('Явный ответ восстанавливается без запуска команды, рестарт '+restart,async()=>{
  const dir=mkdtempSync(join(tmpdir(),'owner-retry-')),file=join(dir,'db');
  const first=setup(openDatabase(file));
  let {db,sessions,calls}=first;
  try {
    sessions.setExperimentalMode(true);
    const main=sessions.get(1);
    main.send('Выполни один раз');
    calls[0].start();
    db.exec("CREATE TRIGGER broken BEFORE INSERT ON secretary_replies BEGIN SELECT RAISE(FAIL,'disk'); END");
    const result=main.replyToUser('Готово');
    expect(result.delivered).toBeFalse();
    expect(replies(db,0).items).toHaveLength(0);
    db.exec('DROP TRIGGER broken');
    if(restart) {
      db.close();
      ({db,sessions,calls}=setup(openDatabase(file)));
      sessions.resumePending();
      const retry=db.query('SELECT deadline FROM owner_reply_retry').get() as {deadline:number}|null;
      if(retry && Date.now()<retry.deadline) expect(replies(db,0).items).toHaveLength(0);
      await Bun.sleep(650);
      expect(calls).toHaveLength(0);
    } else {
      await Bun.sleep(650);
      expect(calls).toHaveLength(1);
      expect(replies(db,0).items).toHaveLength(1);
      // The response to the first MCP call was lost; replay only its explicit text.
      expect(main.replyToUser('Готово')).toEqual({delivered:true});
      calls[0].answer('NO_REPLY');
      await tick();
    }
    const items=replies(db,0).items;
    expect(items.map(i=>i.text)).toEqual(['Готово']);
    expect(db.query('SELECT id,cursor,text FROM owner_reply_outbox').all()).toEqual([{id:result.replyId,cursor:items[0].cursor,text:null}]);
    expect(chatPage(db,1,undefined,undefined,true).messages.filter(m=>m.kind==='agent').map(m=>m.text)).toEqual(['Готово']);
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});

test('Сбой первой записи, второй ответ и поздний ACK уточнения не ускоряют повтор и не перезапускают команду',async()=>{
  const {db,sessions,calls}=setup();
  sessions.setExperimentalMode(true);
  const main=sessions.get(1);
  const send=(text:string)=>main.send(text, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {steer:true} });
  send('Задача');
  calls[0].start();
  const ack=Promise.withResolvers<'accepted'>();
  calls[0].options.onSteer!(async(_,dispatch)=>{dispatch();return ack.promise});
  send('Уточнение');
  await tick();
  db.exec("CREATE TRIGGER broken BEFORE INSERT ON owner_reply_outbox BEGIN SELECT RAISE(FAIL,'disk'); END");
  expect(main.replyToUser('Готово').delivered).toBeFalse();
  db.exec('DROP TRIGGER broken');
  db.exec("CREATE TRIGGER broken BEFORE INSERT ON owner_reply_intents BEGIN SELECT RAISE(FAIL,'disk'); END");
  expect(main.replyToUser('Подробности').delivered).toBeFalse();
  expect(main.replyToUser('Готово').delivered).toBeFalse();
  db.exec('DROP TRIGGER broken');
  expect(replies(db,0).items).toHaveLength(0);
  await Bun.sleep(650);
  expect(replies(db,0).items.map(m=>m.text)).toEqual(['Готово','Подробности']);
  ack.resolve('accepted');
  await tick();
  expect(history(main)).toEqual(['user Задача','user Уточнение']);
  const next=setup(db);
  next.sessions.resumePending();
  await tick();
  expect(next.calls).toHaveLength(0);
  expect(replies(db,0).items).toHaveLength(2);
  db.close();
});

test('Очередь предыдущей версии сохраняет ожидающие ответы при добавлении порядка',async()=>{
  const db=openDatabase(':memory:');
  db.exec(`CREATE TABLE owner_reply_outbox(id TEXT PRIMARY KEY, running INTEGER, text TEXT, cursor INTEGER UNIQUE);
    CREATE TABLE owner_reply_intents(id TEXT PRIMARY KEY, running INTEGER, text TEXT NOT NULL);
    INSERT INTO owner_reply_outbox VALUES('a',1,'Первый',NULL),('b',1,'Второй',NULL);
    INSERT INTO owner_reply_intents VALUES('c',1,'Третий');`);
  setup(db);
  await tick();
  expect(replies(db,0).items.map(m=>m.text)).toEqual(['Первый','Второй','Третий']);
  db.close();
});

import {assignmentDecision,reconcileAssignments,updateAssignment} from './assignment-watch';

async function delegatedWatch() {
  const env=setup();
  const worker=await env.create({harness:"codex"});
  env.db.run("INSERT INTO request_steps(id,session,kind,state,created) VALUES(500,1,'request','silent',0)");
  env.sessions.sendToSpecialist(worker.id,'Проведи выпуск А',{delegated:true,parent:500});
  await tick();
  env.calls[0].start();
  const step=worker.acceptedItem!.id;
  expect(env.db.query('SELECT task FROM assignment_watch').values()).toEqual([[step]]);
  return {...env,worker,step};
}

test('Сверка поручения после отката и двух запусков не повторяет команду',async()=>{
  const {db,calls,worker,step,sessions}=await delegatedWatch();
  const checkpoint=crypto.randomUUID();
  expect(()=>updateAssignment(sessions,worker.id,{phase:'retry',checkpoint})).toThrow();
  db.run("INSERT INTO async_jobs(id,owner,duration,created,state,finished,route,notified) VALUES (?,?,10,?,'completed',?,?,1)",[checkpoint,worker.id,Date.now(),Date.now(),JSON.stringify({assignmentStep:step+1})]);
  db.run("INSERT INTO job_tests(id,file,code) VALUES (?,'test.ts',0)",[checkpoint]);
  expect(()=>updateAssignment(sessions,worker.id,{phase:'retry',checkpoint})).toThrow();
  db.run('UPDATE async_jobs SET route=? WHERE id=?',[JSON.stringify({assignmentStep:step}),checkpoint]);
  updateAssignment(sessions,worker.id,{phase:'retry',checkpoint});
  calls[0].answer('NO_REPLY');
  await tick();
  const restored=setup(db);
  const now=Date.now()+65000;
  reconcileAssignments(restored.sessions,now);
  reconcileAssignments(restored.sessions,now);
  await tick();
  expect(restored.calls).toHaveLength(1);
  const call=restored.calls[0];
  expect(call.options.assignmentCheck).toBe(true);
  expect(call.options.mcpRole).toBeUndefined();
  expect(call.options.resumeId).toBeNull();
  expect(call.options.mcpUrl).toBeUndefined();
  expect(call.text).toContain('№'+step);
  expect(call.text).toContain('точка: '+checkpoint);
  expect(call.text).not.toContain('Проведи выпуск А');
  call.start();
  call.answer('Проверено на копии');
  await tick();
  expect(restored.calls[1]?.text).toContain('Проверено на копии');
  restored.calls[1].start();
  restored.calls[1].answer('Принято');
  await tick();
  db.run('UPDATE request_steps SET verified=1 WHERE id=500');
  reconcileAssignments(restored.sessions,now+1000000);
  await tick();
  expect(restored.calls).toHaveLength(2);
});

for (const phase of ['waiting','paused','blocked','stop','busy']) test('Сверка поручения учитывает '+phase,async()=>{
  const {db,calls,worker,sessions}=await delegatedWatch();
  if (phase==='stop') worker.stop();
  else if (phase!=='busy') updateAssignment(sessions,worker.id,{phase});
  if (phase!=='busy') calls[0].answer('NO_REPLY');
  await tick();
  for(const ms of [65000,4200000,8400000]) reconcileAssignments(sessions,Date.now()+ms);
  await tick();
  expect(calls).toHaveLength(1);
  expect(db.query('SELECT count(*) FROM owner_reply_outbox').values()).toEqual([[phase==='blocked'?1:0]]);
  if(phase==='busy') calls[0].answer('NO_REPLY');
});

test('Сверка поручения не дублирует разовое расписание, после рестарта итог возвращается Secretary',async()=>{
  const {db,sessions,worker,calls}=await delegatedWatch();
  const api=dispatcherFor(sessions,worker.id,{},{reauthorize() {}});
  const due=Date.now()+120000;
  await api.execute('schedule_add',{at:new Date(due).toISOString(),message:'Проверь установленную версию'});
  calls[0].answer('NO_REPLY');
  await tick();
  const restored=setup(db);
  reconcileAssignments(restored.sessions,due-1);
  expect(restored.calls).toHaveLength(0);
  restored.sessions.schedules.tick(due);
  restored.sessions.schedules.tick(due+1);
  await tick();
  expect(restored.calls).toHaveLength(1);
  restored.calls[0].start();
  restored.calls[0].answer('Версия проверена');
  await tick();
  expect(restored.calls[1]?.text).toContain('Версия проверена');
  restored.calls[1].start();
  restored.calls[1].answer('Принято');
  await tick();
  reconcileAssignments(restored.sessions,due+600000);
  await tick();
  expect(restored.calls).toHaveLength(3);
  expect(restored.calls[2].text).toContain('Проверка поручения');
  restored.calls[2].start();
  restored.calls[2].answer('NO_REPLY');
  await tick();
});

test('Сверка поручения заменяет штатное возобновление после потери исполнителя',async()=>{
  const {db}=await delegatedWatch();
  const restored=setup(db);
  restored.sessions.resumePending();
  await tick();
  expect(restored.calls).toHaveLength(0);
  reconcileAssignments(restored.sessions,Date.now()+65000);
  await tick();
  expect(restored.calls).toHaveLength(1);
  expect(restored.calls[0].text).toContain('Не повторяй');
  restored.calls[0].start();
  restored.calls[0].answer('NO_REPLY');
  await tick();
});

test('Сверка поручения ждёт решения и допускает только одно продолжение',async()=>{
  const {db,sessions,worker,calls,step}=await delegatedWatch();
  updateAssignment(sessions,worker.id,{phase:'waiting'});
  calls[0].answer('NO_REPLY');
  await tick();
  const now=Date.now()+120000;
  reconcileAssignments(sessions,now);
  expect(calls).toHaveLength(1);
  assignmentDecision(db,'Продолжить поручение №'+step);
  reconcileAssignments(sessions,now);
  reconcileAssignments(sessions,now+60000);
  await tick();
  expect(calls).toHaveLength(2);
  calls[1].start();
  calls[1].answer('NO_REPLY');
  await tick();
});

test('Сверка поручения с блокером и расписанием даёт один статус и не повторяет запуск',async()=>{
  const {db,sessions,worker,calls}=await delegatedWatch();
  const api=dispatcherFor(sessions,worker.id,{},{reauthorize() {}});
  const due=Date.now()+120000;
  await api.execute('schedule_add',{at:new Date(due).toISOString(),message:'Проверь установленную версию'});
  await api.execute('assignment_status',{phase:'blocked'});
  calls[0].answer('NO_REPLY');
  await tick();
  for(const time of [due,due+60000]){
    sessions.schedules.tick(time);
    reconcileAssignments(sessions,time);
  }
  expect(calls).toHaveLength(1);
  expect(db.query('SELECT count(*) FROM owner_reply_outbox').values()).toEqual([[1]]);
});

test('Сверка поручения не снимает паузу Owner и не оставляет запуск для старого Host',async()=>{
  const {db,sessions,worker,calls,step}=await delegatedWatch();
  const api=dispatcherFor(sessions,worker.id,{},{reauthorize() {}});
  await api.execute('schedule_add',{at:new Date(Date.now()+120000).toISOString(),message:'Проверить версию'});
  assignmentDecision(db,'Приостановить поручение №'+step);
  expect(()=>updateAssignment(sessions,worker.id,{phase:'retry'})).toThrow();
  expect(db.query('SELECT count(*) FROM schedules WHERE next_run IS NOT NULL').values()).toEqual([[0]]);
  calls[0].answer('NO_REPLY');
  await tick();
  reconcileAssignments(sessions,Date.now()+180000);
  expect(calls).toHaveLength(1);
});

test('Сверка поручения при паузе после постановки не запускает обычный ход и не переживает откат как команда',async()=>{
  const {db,sessions,worker,calls,step}=await delegatedWatch();
  calls[0].answer('NO_REPLY');
  await tick();
  reconcileAssignments(sessions,Date.now()+65000);
  await tick();
  expect(calls[1].options.assignmentCheck).toBe(true);
  expect(db.query("SELECT json_extract(images,'$.isolated') FROM pending_messages WHERE session_id=?").values(worker.id)).toEqual([[1]]);
  assignmentDecision(db,'Приостановить поручение №'+step);
  expect(()=>calls[1].start()).toThrow('Продолжение приостановлено');
  calls[1].end(false);
  await tick();
  const restored=setup(db);
  restored.sessions.resumePending();
  await tick();
  expect(restored.calls).toHaveLength(0);
});

test('Сверка поручения переносит оставшиеся расписания за новым шагом и уважает отмену',async()=>{
  const {db,sessions,worker,calls,step}=await delegatedWatch();
  const api=dispatcherFor(sessions,worker.id,{},{reauthorize() {}});
  const due=Date.now()+120000;
  for (const n of [1,2]) await api.execute('schedule_add',{at:new Date(due).toISOString(),message:'Сверка '+n});
  sessions.schedules.tick(due);
  expect(db.query('SELECT count(*) FROM schedules').values()).toEqual([[2]]);
  calls[0].answer('NO_REPLY');
  await tick();
  sessions.schedules.tick(due);
  await tick();
  expect(calls).toHaveLength(2);
  calls[1].start();
  assignmentDecision(db,'Отменить поручение №'+step);
  expect(db.query('SELECT count(*) FROM schedules').values()).toEqual([[0]]);
  calls[1].answer('NO_REPLY');
  await tick();
  sessions.schedules.tick(due+1);
  reconcileAssignments(sessions,due+600000);
  await tick();
  expect(calls).toHaveLength(2);
});

test('Сверка поручения сохраняет паузу между dispatch и ACK и не создаёт активное воспроизведение',async()=>{
  const {db,sessions,worker,calls,step}=await delegatedWatch();
  const api=dispatcherFor(sessions,worker.id,{},{reauthorize() {}});
  const due=Date.now()+65000;
  await api.execute('schedule_add',{at:new Date(due).toISOString(),message:'Сверка версии'});
  calls[0].answer('NO_REPLY');
  await tick();
  sessions.schedules.tick(due);
  await tick();
  calls[1].options.onDispatching();
  assignmentDecision(db,'Приостановить поручение №'+step);
  calls[1].options.onAccepted();
  expect(db.query('SELECT phase,step FROM assignment_watch').values()).toEqual([['paused',worker.acceptedItem!.id]]);
  expect(db.query('SELECT session_id FROM active_turns').values()).toEqual([]);
  await expect(api.execute('schedule_add',{at:new Date(due+1000).toISOString(),message:'Позже'})).rejects.toThrow();
  calls[1].answer('NO_REPLY');
  await tick();
});

test('Сверка поручения возвращает ответственность Secretary после удаления исполнителя',async()=>{
  const {db,sessions,worker,calls,step}=await delegatedWatch();
  calls[0].answer('NO_REPLY');
  await tick();
  sessions.delete(worker.id);
  const restored=setup(db);
  for (let n=1;n<=2;n++) reconcileAssignments(restored.sessions,Date.now()+70000*n);
  await tick();
  expect(restored.calls).toHaveLength(1);
  expect(restored.calls[0].options.secretary).toBe(true);
  expect(restored.calls[0].text).toContain('№'+step);
  expect(restored.calls[0].text).not.toContain('Проведи выпуск А');
  restored.calls[0].start();
  restored.calls[0].answer('NO_REPLY');
  await tick();
  reconcileAssignments(restored.sessions,Date.now()+350000);
  await tick();
  expect(restored.calls).toHaveLength(2);
  expect(restored.calls[1].options.secretary).toBe(true);
  restored.calls[1].start();
  restored.calls[1].answer('NO_REPLY');
  await tick();
});

test('Сверка поручения передаёт следующий шаг исполнителю без второго цикла контроля',async()=>{
  const {db,sessions,worker,calls,step}=await delegatedWatch();
  calls[0].answer('NO_REPLY');
  await tick();
  reconcileAssignments(sessions,Date.now()+65000);
  await tick();
  calls[1].start();
  calls[1].answer('На диске остался предыдущий SHA');
  await tick();
  expect(calls[2].text).toContain('Продолжи работу с проверенной точки');
  calls[2].start();
  sessions.sendToSpecialist(worker.id,'Исправь проверку на копии',{delegated:true,parent:sessions.get(1).requestSource});
  await tick();
  calls[3].start();
  expect(db.query('SELECT task,step,attempts FROM assignment_watch').values()).toEqual([[step,worker.acceptedItem!.id,1]]);
  calls[2].answer('NO_REPLY');
  calls[3].answer('NO_REPLY');
  await tick();
});

for (const cancel of [true,false]) test('Сверка поручения при передаче другому Specialist, отмена '+cancel,async()=>{
  const {db,sessions,worker,calls,step,create}=await delegatedWatch();
  const next=await create({harness:'codex'});
  calls[0].answer('NO_REPLY');
  await tick();
  reconcileAssignments(sessions,Date.now()+65000);
  await tick();
  calls[1].start();
  calls[1].answer('Версия требует проверки');
  await tick();
  calls[2].start();
  sessions.sendToSpecialist(next.id,'Проверь на стенде',{delegated:true,parent:sessions.get(1).requestSource});
  await tick();
  if (cancel) {
    assignmentDecision(db,'Отменить поручение №'+step);
    expect(()=>calls[3].start()).toThrow('Продолжение приостановлено');
    calls[3].end(false);
  } else {
    calls[3].start();
    expect(db.query('SELECT task,owner,step,attempts FROM assignment_watch').values()).toEqual([[step,next.id,next.acceptedItem!.id,1]]);
    calls[3].answer('NO_REPLY');
  }
  calls[2].answer('NO_REPLY');
  await tick();
  reconcileAssignments(sessions,Date.now()+800000);
  await tick();
  expect(calls.length).toBe(cancel?4:5);
  if (!cancel) {
    expect(calls[4].text).toContain('№'+step);
    calls[4].start();
    calls[4].answer('NO_REPLY');
    await tick();
  }
});

test('Сверка поручения при передаче закрывает расписание прежнего исполнителя до отмены',async()=>{
  const {db,sessions,worker,calls,step,create}=await delegatedWatch();
  const next=await create({harness:'codex'});
  const api=dispatcherFor(sessions,worker.id,{},{reauthorize() {}});
  const due=Date.now()+65000;
  await api.execute('schedule_add',{at:new Date(due).toISOString(),message:'Старое продолжение'});
  calls[0].answer('Нужен другой исполнитель');
  await tick();
  calls[1].start();
  sessions.sendToSpecialist(next.id,'Проверь на стенде',{delegated:true,parent:sessions.get(1).requestSource});
  await tick();
  sessions.schedules.tick(due);
  expect(calls).toHaveLength(3);
  calls[2].start();
  expect(db.query('SELECT count(*) FROM schedules').values()).toEqual([[0]]);
  assignmentDecision(db,'Отменить поручение №'+step);
  calls[1].answer('NO_REPLY');
  calls[2].answer('NO_REPLY');
  await tick();
  const restored=setup(db);
  restored.sessions.schedules.tick(due+1);
  reconcileAssignments(restored.sessions,due+600000);
  expect(restored.calls).toHaveLength(0);
});

test('Сверка поручения не передаёт работу, когда продолжение уже отправлено и ожидает ACK',async()=>{
  const {db,sessions,worker,calls,step,create}=await delegatedWatch();
  const next=await create({harness:'codex'});
  const api=dispatcherFor(sessions,worker.id,{},{reauthorize() {}});
  const due=Date.now()+65000;
  await api.execute('schedule_add',{at:new Date(due).toISOString(),message:'Сверка на месте'});
  calls[0].answer('Промежуточный отчёт');
  await tick();
  calls[1].start();
  sessions.schedules.tick(due);
  await tick();
  calls[2].options.onDispatching();
  const send=()=>sessions.sendToSpecialist(next.id,'Параллельное действие',{delegated:true,parent:sessions.get(1).requestSource});
  expect(send).toThrow('уже есть продолжение');
  calls[2].options.onAccepted();
  expect(send).toThrow('уже есть продолжение');
  expect(db.query('SELECT task,owner FROM assignment_watch').values()).toEqual([[step,worker.id]]);
  expect(calls).toHaveLength(3);
  calls[1].answer('NO_REPLY');
  calls[2].answer('NO_REPLY');
  await tick();
});

test('Сверка поручения при передаче А → Б → В отклоняет старый отчёт Б даже после удаления А и Б',async()=>{
  const {db,sessions,worker,calls,step,create}=await delegatedWatch();
  const b=await create({harness:'codex'});
  const c=await create({harness:'codex'});
  calls[0].answer('Этап А');
  await tick();
  calls[1].start();
  const send=(id:number,parent:number)=>sessions.sendToSpecialist(id,'Следующий этап',{delegated:true,parent});
  send(b.id,sessions.get(1).requestSource!);
  await tick();
  calls[2].start();
  calls[1].answer('NO_REPLY');
  await tick();
  calls[2].answer('Этап Б');
  await tick();
  calls[3].start();
  const old=sessions.get(1).requestSource!;
  send(c.id,old);
  await tick();
  calls[4].start();
  sessions.delete(worker.id);
  expect(()=>send(b.id,old)).toThrow('уже есть продолжение');
  sessions.delete(b.id);
  expect(()=>send(c.id,old)).toThrow('уже есть продолжение');
  expect(db.query('SELECT task,owner FROM assignment_watch').values()).toEqual([[step,c.id]]);
  calls[3].answer('NO_REPLY');
  calls[4].answer('NO_REPLY');
  await tick();
});

test('Сверка поручения при передаче через steer не обходит отмену в занятом Specialist',async()=>{
  const {db,sessions,calls,step,create}=await delegatedWatch();
  const next=await create({harness:'codex'});
  calls[0].answer('NO_REPLY');
  await tick();
  reconcileAssignments(sessions,Date.now()+65000);
  await tick();
  calls[1].start();
  calls[1].answer('Нужна проверка');
  await tick();
  calls[2].start();
  sessions.sendToSpecialist(next.id,'Другая работа',{delegated:true});
  await tick();
  calls[3].start();
  const steered:string[]=[];
  calls[3].options.onSteer!(async(text,dispatch)=>{dispatch();steered.push(text);return 'accepted'});
  sessions.sendToSpecialist(next.id,'Защищённое продолжение',{delegated:true,parent:sessions.get(1).requestSource,mode:'steer',clientMessageId:crypto.randomUUID()});
  assignmentDecision(db,'Отменить поручение №'+step);
  await tick();
  calls[3].answer('NO_REPLY');
  calls[2].answer('NO_REPLY');
  await tick();
  expect(steered).toEqual([]);
  expect(calls).toHaveLength(4);
});

for (const cancel of [true,false]) test('Сверка поручения А приходит во время запроса Б отдельным ходом, отмена '+cancel, async()=>{
  const {db,sessions,calls,worker,step}=await delegatedWatch();
  calls[0].answer('NO_REPLY');
  await tick();
  reconcileAssignments(sessions,Date.now()+65000);
  await tick();
  calls[1].start();
  const secretary=sessions.get(1);
  secretary.send('Запрос Б', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  await tick();
  calls[2].start();
  const sourceB=secretary.requestSource;
  const steered:string[]=[];
  calls[2].options.onSteer!(async(text,dispatch)=>{dispatch();steered.push(text);return 'accepted'});
  calls[1].answer('Проверка А');
  await tick();
  expect(steered).toEqual([]);
  expect(secretary.requestSource).toBe(sourceB);
  if (cancel) assignmentDecision(db,'Отменить поручение №'+step);
  calls[2].answer('NO_REPLY');
  await tick();
  if (!cancel) {
    expect(calls[3].text).toContain('Проверка А');
    calls[3].start();
    expect(calls[3].options.onSteer).toBeUndefined();
    const parent=secretary.requestSource;
    expect(db.query('SELECT p.parent=w.step FROM request_steps p JOIN assignment_watch w ON w.task=? WHERE p.id=? AND p.kind=\'report\'').values(step,parent!)).toEqual([[1]]);
    sessions.sendToSpecialist(worker.id,'Продолжи А',{delegated:true,parent});
    await tick();
    calls[4].start();
    expect(db.query('SELECT task,step FROM assignment_watch').values()).toEqual([[step,worker.acceptedItem!.id]]);
    calls[4].answer('NO_REPLY');
    calls[3].answer('NO_REPLY');
    await tick();
  }
  expect(calls).toHaveLength(cancel ? 3 : 5);
});

async function legacyReport() {
  const env=await delegatedWatch();
  const {db,sessions,calls,step}=env;
  calls[0].answer('NO_REPLY');
  await tick();
  const report=crypto.randomUUID();
  db.run('UPDATE request_steps SET report=? WHERE id=?',[report,step]);
  const item=sessions.get(1).queue.add('Отчёт А',[],false,false,undefined,[],{origin:{kind:'report',report},mode:'steer'});
  db.run("UPDATE pending_messages SET images=json_remove(images,'$.assignmentTask','$.isolated') WHERE id=?",[item.id]);
  return {...env,item};
}

for (const cancel of [true,false]) test('Старый отчёт привязывается к поручению до восстановления очереди, отмена '+cancel, async()=>{
  const {db,step,item}=await legacyReport();
  if (cancel) assignmentDecision(db,'Отменить поручение №'+step);
  const restored=setup(db);
  const saved=db.query("SELECT json_extract(images,'$.assignmentTask'),json_extract(images,'$.isolated') FROM pending_messages WHERE id=?").values(item.id);
  restored.sessions.resumePending();
  await tick();
  expect(restored.calls).toHaveLength(cancel ? 0 : 1);
  if (!cancel) {
    const call=restored.calls[0];
    expect(call.options.onSteer).toBeUndefined();
    call.start();
    expect(restored.sessions.get(1).requestSource).toBe(item.id);
    call.answer('NO_REPLY');
    await tick();
  }
  expect(saved).toEqual([[step,1]]);
  expect(pending(db)).toBe(0);
});

test('Старый отчёт при старте откладывает только своё просроченное продолжение',async()=>{
  const {db,sessions,step,worker,create}=await legacyReport();
  const other=await create();
  const due=Date.now()-1000;
  const at=new Date(due).toISOString();
  sessions.schedules.add(worker.id,'Продолжение А',undefined,at,due-1,ReportRoute.Secretary,step);
  sessions.schedules.add(other.id,'Независимое Б',undefined,at,due-1);

  const restored=setup(db);
  restored.sessions.resumePending();
  restored.sessions.schedules.tick();
  await tick();
  expect(restored.calls).toHaveLength(2);
  expect(restored.sessions.schedules.list([worker.id,other.id])).toMatchObject([{text:'Продолжение А',next_run:due}]);
  for (const text of ['Независимое Б','Отчёт А']) {
    const call=restored.calls.find(c=>c.text.includes(text))!;
    call.start();
    call.answer('NO_REPLY');
    await tick();
  }
  restored.sessions.schedules.tick();
  restored.sessions.schedules.tick();
  await tick();
  expect(restored.calls).toHaveLength(3);
  expect(restored.calls[2].text).toContain('Продолжение А');
  restored.calls[2].start();
  restored.calls[2].answer('NO_REPLY');
  await tick();
  expect(restored.sessions.schedules.list([worker.id,other.id])).toHaveLength(0);
});

for (const removed of [false,true]) test('Старый отчёт после Stop не запускается и сохраняет квитанцию, удаление '+removed,async()=>{
  const {db,sessions,worker,item}=await legacyReport();
  worker.stop();
  if (removed) sessions.delete(worker.id);
  const restored=setup(db);
  restored.sessions.resumePending();
  await tick();
  expect(restored.calls).toHaveLength(0);
  expect(db.query(`SELECT r.state,json_extract(e.json,'$.type') FROM request_steps r
    JOIN events e ON e.rowid=r.input WHERE r.id=?`).values(item.id)).toEqual([['cancelled','cancelled']]);
  expect(pending(db)).toBe(0);
});

test('Старый отчёт без контроля поручения сохраняет штатную доставку',async()=>{
  const {db,step}=await legacyReport();
  db.run('DELETE FROM assignment_watch WHERE task=?',[step]);
  db.run('DELETE FROM assignment_retired WHERE step=?',[step]);
  const restored=setup(db);
  restored.sessions.resumePending();
  await tick();
  expect(restored.calls).toHaveLength(1);
  const call=restored.calls[0];
  expect(call.text).toContain('Отчёт А');
  expect(call.options.onSteer).toBeFunction();
  call.start();
  call.answer('NO_REPLY');
  await tick();
});

test('Android trust: только новый прямой текст с ключом, steer свободного чата и потеря связи',async()=>{
  const {sessions,calls,db} = setup();
  const main = sessions.get(1);
  const android = main.androidActions = new AndroidActions();
  const phone = () => {};
  const pc = () => {};
  const scope = android.connect(phone,'host','phone');
  android.connect(pc,'host','desktop');
  const state = {protocol:4,allApps:true,installed:[],trusted:true,turnRevocation:true,remote:true,scope};
  const {registration} = android.state(phone,state)!;
  const mcp = dispatcherFor(sessions,1,{android},{reauthorize() {}});
  const info = () => mcp.execute('android_action',{action:'capabilities'});
  const request = 'Открой на телефоне каталог';
  function send(peer:typeof pc, key?:string, text=request, id=crypto.randomUUID(), images:unknown[]=[]) {
    main.send(text, images, { inputFiles: [], clientMessageId: id, ownerInput: {peer,androidRegistration:key,steer:true} });
  }
  async function check(available:boolean) {
    const call = calls.at(-1)!;
    call.start();
    expect(await info()).toMatchObject({available});
    call.answer('done');
    await tick();
  }
  const id = crypto.randomUUID();
  send(phone,registration,request,id);
  expect(android.run({action:'capabilities'},undefined,main)).toMatchObject({available:false});
  await check(true);
  send(phone,registration,request,id);
  expect(calls).toHaveLength(1);
  send(phone);
  await check(false);
  send(phone,registration,'Цитата «Открой на телефоне каталог»');
  await check(false);
  send(pc,registration);
  await check(false);
  const old = android.trustedStatus(pc).registration;
  android.remove(pc);
  const reconnect = () => {};
  android.connect(reconnect,'host','desktop');
  send(reconnect,old);
  await check(false);
  const current = android.trustedStatus(reconnect).registration;
  send(reconnect,current);
  await check(true);
  send(reconnect,current);
  await check(false);
  send(phone,registration,request,crypto.randomUUID(),[{type:'image/jpeg',data:'/9j/'}]);
  await check(false);
  send(phone,registration);
  const active = calls.at(-1)!;
  active.start();
  expect(await info()).toMatchObject({available:true});
  send(phone,registration);
  expect(await info()).toMatchObject({available:false});
  active.answer('done');
  await tick();
  await check(false);
  send(phone,registration);
  android.state(phone,{installed:null});
  android.state(phone,state);
  await check(false);
  db.close();
});

test('сжатие Specialist при нехватке памяти показывает понятную причину без повтора', async () => {
  const {calls,create,db} = setup();
  const s = await create();
  s.send('привет');
  calls[0].start();
  calls[0].answer('ответ');
  await tick();
  const compact = s.compact();
  const {WorkerPressure} = await import('./resources');
  calls[1].fail(new WorkerPressure('MEMORY_RESERVE'));
  await compact;
  expect(chatPage(db,s.id).messages.filter(m=>m.kind === 'error')).toMatchObject([{resourceNotice:true}]);
  expect(calls).toHaveLength(2);
});

import {verifyUpdate} from './update-receipt';
const revision='a'.repeat(40);

test('Окно обновления: без verified тишина, после потери сигнала один обычный ход и отчёт',async()=>{
  const {db,sessions,worker,calls,step}=await delegatedWatch();
  const {ticket}=updateAssignment(sessions,worker.id,{phase:'update',revision}) as {ticket:string};
  expect(()=>verifyUpdate(db,ticket,revision)).toThrow();
  calls[0].answer('NO_REPLY');
  await tick();
  expect(db.query('SELECT * FROM active_turns').values()).toHaveLength(0);
  const restored=setup(db);
  db.run('UPDATE release_wait SET restarted=1');
  const now=Date.now()+3600000;
  reconcileAssignments(restored.sessions,now);
  expect(restored.calls).toHaveLength(0);
  expect(()=>verifyUpdate(db,crypto.randomUUID(),revision)).toThrow();
  verifyUpdate(db,ticket,revision);
  verifyUpdate(db,ticket,revision);
  db.run("CREATE TRIGGER unavailable BEFORE INSERT ON pending_messages BEGIN SELECT RAISE(ABORT,'disk'); END");
  reconcileAssignments(restored.sessions,now);
  db.run('DROP TRIGGER unavailable');
  expect(db.query('SELECT verified FROM release_wait').values()).toEqual([[1]]);
  reconcileAssignments(restored.sessions,now+61000);
  reconcileAssignments(restored.sessions,now+61000);
  await tick();
  expect(restored.calls).toHaveLength(1);
  const call=restored.calls[0];
  expect(call.options.assignmentCheck).toBe(false);
  expect(call.text).toContain('№'+step);
  expect(call.text).not.toContain('Проведи выпуск А');
  call.start();
  call.answer('Проверил следующую задачу');
  await tick();
  expect(restored.calls[1]?.text).toContain('Проверил следующую задачу');
  expect(db.query('SELECT * FROM release_wait').values()).toHaveLength(0);
  restored.calls[1].start();
  restored.calls[1].answer('NO_REPLY');
  await tick();
});

for (const action of ['Приостановить','Отменить','stop']) test('После verified действует '+action,async()=>{
  const {db,sessions,worker,calls,step}=await delegatedWatch();
  const {ticket}=updateAssignment(sessions,worker.id,{phase:'update',revision}) as {ticket:string};
  calls[0].answer('NO_REPLY');
  await tick();
  db.run('UPDATE release_wait SET restarted=1');
  verifyUpdate(db,ticket,revision);
  if (action==='stop') worker.stop();
  else assignmentDecision(db,action+' поручение №'+step);
  reconcileAssignments(setup(db).sessions,Date.now()+3600000);
  expect(db.query('SELECT * FROM release_wait').values()).toHaveLength(0);
  expect(db.query("SELECT id FROM request_steps WHERE kind='resume'").values()).toHaveLength(0);
});

test('Потерянный ответ assignment_status возвращает тот же ticket только до паузы',async()=>{
  const {db,sessions,worker,calls,step}=await delegatedWatch();
  const request=()=>updateAssignment(sessions,worker.id,{phase:'update',revision});
  const first=request();
  expect(request()).toEqual(first);
  expect(()=>updateAssignment(sessions,worker.id,{phase:'update',revision:'b'.repeat(40)})).toThrow();
  expect(db.query('SELECT count(*) FROM release_wait').values()).toEqual([[1]]);
  assignmentDecision(db,'Приостановить поручение №'+step);
  expect(request).toThrow();
  calls[0].answer('NO_REPLY');
  await tick();
});

test('Рестарт до NO_REPLY: только после verified выполняется одна изолированная сверка',async()=>{
  const {db,sessions,worker,step}=await delegatedWatch();
  const {ticket}=updateAssignment(sessions,worker.id,{phase:'update',revision}) as {ticket:string};
  const restored=setup(db);
  expect(db.query('SELECT state FROM request_steps WHERE id=?').values(step)).toEqual([['unknown']]);
  db.run('UPDATE release_wait SET restarted=1');
  restored.sessions.resumePending();
  reconcileAssignments(restored.sessions,Date.now()+3600000);
  await tick();
  expect(restored.calls).toHaveLength(0);
  verifyUpdate(db,ticket,revision);
  reconcileAssignments(restored.sessions);
  reconcileAssignments(restored.sessions);
  await tick();
  expect(restored.calls).toHaveLength(1);
  const check=restored.calls[0];
  expect(check.options.assignmentCheck).toBe(true);
  expect(check.options.mcpUrl).toBeUndefined();
  expect(check.text).not.toContain('Проведи выпуск А');
  check.start();
  check.answer('NO_REPLY');
  await tick();
});

import {runningRevision} from './update-receipt';

async function queuedUpdate() {
  const {db,sessions,worker,calls}=await delegatedWatch();
  const sha=runningRevision();
  const {ticket}=updateAssignment(sessions,worker.id,{phase:'update',revision:sha}) as {ticket:string};
  calls[0].answer('NO_REPLY');
  await tick();
  const restored=setup(db);
  verifyUpdate(db,ticket,sha);
  const target=restored.sessions.get(worker.id);
  spyOn(target,'enqueueAssignment').mockImplementation((_mode,text,parent,claim)=>{
    target.queue.add(text,[],false,false,undefined,[],{origin:{kind:'resume',parent},route:ReportRoute.Secretary,...claim});
  });
  db.run(`CREATE TEMP TRIGGER require_protected_resume BEFORE INSERT ON pending_messages
    WHEN NEW.launch_failures != -3 OR json_extract(NEW.images,'$.updateFailures') IS NOT 0
      OR json_extract(NEW.images,'$.updateTicket') IS NULL
    BEGIN SELECT RAISE(ABORT,'Продолжение без защиты от отката'); END`);
  try { reconcileAssignments(restored.sessions); }
  finally { db.run('DROP TRIGGER require_protected_resume'); }
  return {db,target,sha,ticket};
}

test('Истёкший повтор после обновления не запускается ни по ID, ни после рестарта',async()=>{
  const {db,target}=await queuedUpdate();
  const queue=target.queue;
  const [item]=queue.peek();
  expect(item).toBeDefined();
  queue.recordFailure([item],new Error('ETIMEDOUT'));
  expect(queue.select('retry').items).toEqual([item]);
  db.run("UPDATE pending_messages SET images=json_set(images,'$.expiresAt',1,'$.retryAt',1) WHERE id=?",[item.id]);
  expect(queue.select('retry').items).toEqual([]);
  expect(queue.select('next',item.id).items).toEqual([]);
  const counters=()=>db.query("SELECT launch_failures,json_extract(images,'$.updateFailures') FROM pending_messages WHERE id=?").values(item.id);
  expect(counters()).toEqual([[-3,-3]]);
  const back=setup(Database.deserialize(db.serialize()));
  back.sessions.resumePending();
  reconcileAssignments(back.sessions);
  await tick();
  expect(back.calls).toHaveLength(0);
  expect(back.sessions.get(target.id).queue.select('resume').items).toEqual([]);
  expect(queue.promote(item.id,[],true)).toBe(item);
  expect(counters()).toEqual([[-3,0]]);
  expect(queue.select('next').items).toEqual([item]);
});

test('Откат после постановки: A → B → A сохраняет ID и требует новой проверки',async()=>{
  const {db,sha,ticket}=await queuedUpdate();
  const queued=db.query("SELECT id FROM request_steps WHERE kind='resume'").values();
  expect(queued).toHaveLength(1);
  expect(db.query('SELECT revision FROM release_wait').values()).toEqual([[sha]]);
  db.run('UPDATE release_wait SET revision=?',[revision]);
  const wrong=setup(db);
  wrong.sessions.resumePending();
  reconcileAssignments(wrong.sessions,Date.now()+3600000);
  await tick();
  expect(wrong.calls).toHaveLength(0);
  expect(db.query('SELECT id FROM pending_messages').values()).toEqual(queued);
  db.run('UPDATE release_wait SET revision=?',[sha]);
  const back=setup(db);
  back.sessions.resumePending();
  reconcileAssignments(back.sessions);
  await tick();
  expect(back.calls).toHaveLength(0);
  expect(db.query('SELECT restarted,verified FROM release_wait').values()).toEqual([[1,0]]);
  verifyUpdate(db,ticket,sha);
  reconcileAssignments(back.sessions);
  reconcileAssignments(back.sessions);
  await tick();
  expect(back.calls).toHaveLength(1);
  back.calls[0].start();
  expect(db.query('SELECT * FROM release_wait').values()).toHaveLength(0);
  expect(db.query("SELECT id FROM request_steps WHERE kind='resume'").values()).toEqual(queued);
  back.calls[0].answer('NO_REPLY');
  await tick();
});

for (const rollback of [true,false]) test('До постановки: '+(rollback?'A → B → A требует новой проверки':'A → A сохраняет квитанцию'),async()=>{
  const {db,sessions,worker,calls}=await delegatedWatch();
  const sha=runningRevision();
  const {ticket}=updateAssignment(sessions,worker.id,{phase:'update',revision:sha}) as {ticket:string};
  calls[0].answer('NO_REPLY');
  await tick();
  setup(db);
  verifyUpdate(db,ticket,sha);
  if (rollback) {
    db.run('UPDATE release_wait SET revision=?',[revision]);
    const other=setup(db);
    reconcileAssignments(other.sessions);
    expect(other.calls).toHaveLength(0);
    expect(()=>verifyUpdate(db,ticket,sha)).toThrow();
    db.run('UPDATE release_wait SET revision=?',[sha]);
  }
  const back=setup(db);
  reconcileAssignments(back.sessions);
  await tick();
  if (rollback) {
    expect(back.calls).toHaveLength(0);
    expect(db.query("SELECT id FROM request_steps WHERE kind='resume'").values()).toHaveLength(0);
    verifyUpdate(db,ticket,sha);
  }
  reconcileAssignments(back.sessions);
  await tick();
  expect(back.calls).toHaveLength(1);
  back.calls[0].start();
  back.calls[0].answer('NO_REPLY');
  await tick();
});

test('Стоп: 19 запоздалых кликов по первому ходу не отменяют очередь при запуске следующих',async()=>{
  const {sessions,calls,db}=setup();
  const s=sessions.get(1);
  s.send('LONG'); calls[0].start();
  const target=sessions.list().find(row=>row.id===s.id)!.interruptTarget;
  expect(target).toBeString();
  const ids=Array.from({length:19},(_,i)=>i%2
    ? s.enqueueReport('report '+i).id
    : s.sendDelegated('task '+i,'follow_up',crypto.randomUUID()).queueId);
  expect(s.interrupt('first',target)).toBe(true);
  expect(s.interrupt('repeat',target)).toBe(false);
  calls[0].end(false); await tick();
  const order=[...ids.filter((_,i)=>!(i%2)),...ids.filter((_,i)=>i%2)];
  for(const [i,id] of order.entries()){
    const next=calls[i+1];
    expect(s.interrupt('late-'+i,target)).toBe(false);
    expect(next.options.interrupt.aborted).toBe(false);
    expect(s.deliveryStatus(id)).toBe('dispatching');
    next.start();
    expect(s.deliveryStatus(id)).toBe('accepted');
    next.answer('NO_REPLY'); await tick();
  }
  expect(calls).toHaveLength(20);
  expect(s.events().filter(e=>e.type==='user' && ids.includes(e.queueId)).map(e=>e.queueId)).toEqual(order);
  expect(pending(db)).toBe(0);
});

test('Стоп: явная отмена очищает очередь и не возобновляет задания после перезапуска',async()=>{
  const {sessions,calls,db}=setup();
  const s=sessions.get(1);
  s.send('LONG'); calls[0].start();
  const key=crypto.randomUUID();
  const job=s.sendDelegated('task','follow_up',key);
  const report=s.enqueueReport('report');
  sessions.stop(1);
  calls[0].end(false); await tick();
  const restored=setup(Database.deserialize(db.serialize()));
  restored.sessions.resumePending();
  const again=restored.sessions.get(1);
  expect(again.sendDelegated('task','follow_up',key)).toEqual({...job,delivery:'cancelled'});
  expect(again.deliveryStatus(report.id)).toBe('cancelled');
  await tick();
  expect(restored.calls).toHaveLength(0);
});

test('Стоп: срочная смена хода обновляет цель даже без промежуточного idle', async()=>{
  const {sessions,calls}=setup();
  const s=sessions.get(1);
  s.send('first'); calls[0].start();
  const old=s.interruptTarget;
  s.send('urgent', [], { immediate: true });
  calls[0].end(false); await tick();
  const current=sessions.list().find(row=>row.id===1)!.interruptTarget;
  expect(current).toBeString();
  expect(current).not.toBe(old);
  expect(s.interrupt('old',old)).toBe(false);
  calls[1].start();
  expect(s.interrupt('fresh',current)).toBe(true);
  expect(calls[1].options.interrupt.aborted).toBe(true);
  calls[1].end(false); await tick();
});

async function automaticReports(count:number) {
  const env=setup();
  const {sessions,calls,create,db}=env;
  const secretary=sessions.get(1);
  secretary.send('MAIN', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  calls[0].start();
  const root=secretary.requestSource!;
  const specialists=[];
  for (let i=0;i<count;i++) {
    const specialist=await create();
    specialists.push(specialist);
    sessions.sendToSpecialist(specialist.id,'TASK '+i,{delegated:true,parent:root,mode:'follow_up',clientMessageId:crypto.randomUUID()});
    await tick();
    calls[i+1].start();
  }
  expect(db.query('SELECT count(*) FROM assignment_watch WHERE root=?').values(root)).toEqual([[count]]);
  return {...env,secretary,root,specialists};
}

test('steer: совместимые события до финала — автоматические отчёты Worker → Specialist → Secretary',async()=>{
  const {secretary,sessions,root,specialists,create,calls,db}=await automaticReports(5);
  const worker=await create({parentId:specialists[0].id});
  const received:string[][]=[[],[]];
  const ack=Promise.withResolvers<'accepted'>();
  for (const index of [0,1]) calls[index].options.onSteer!(async(text,dispatch)=>{
    dispatch(); received[index].push(text);
    if (!index && received[index].length===1) return ack.promise;
    return 'accepted';
  });
  worker.sendDelegated('WORK','follow_up',crypto.randomUUID(),false,false,specialists[0].workerAssignment);
  await tick();
  calls[6].start(); calls[6].answer('WORKER-RESULT'); await tick();
  expect(received[1]).toHaveLength(1);
  expect(received[1][0]).toContain('WORKER-RESULT');
  expect(received[0]).toEqual([]);
  expect(calls[1].options.interrupt.aborted).toBe(false);
  for (let i=1;i<=5;i++) { calls[i].answer('SPECIALIST-'+i); await tick(); }
  expect(received[0]).toHaveLength(1);
  ack.resolve('accepted'); await tick();
  expect(received[0]).toHaveLength(5);
  received[0].forEach((text,i)=>expect(text).toContain('SPECIALIST-'+(i+1)));
  expect(received[0].join('')).not.toContain('WORKER-RESULT');
  expect(calls[0].options.interrupt.aborted).toBe(false);
  expect(secretary.requestSource).toBe(root);
  expect(db.query("SELECT count(*) FROM request_steps WHERE kind='report' AND session=1 AND turn_id=? AND state='accepted'").values(root)).toEqual([[5]]);
  calls[0].answer('DONE'); await tick();
  expect(calls).toHaveLength(7);
  expect(pending(db)).toBe(0);
  const restored=setup(Database.deserialize(db.serialize()));
  restored.sessions.resumePending(); await tick();
  expect(restored.calls).toHaveLength(0);
});

for (const scenario of ['lost','cancel','other']) test('steer: совместимые события до финала — защита отчёта '+scenario,async()=>{
  const {secretary,calls,db}=await automaticReports(1);
  let current=calls[0];
  if (scenario==='other') {
    current.answer('NO_REPLY'); await tick();
    secretary.send('OTHER', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
    await tick(); current=calls[2]; current.start();
  }
  let sent=0;
  current.options.onSteer!(async(_,dispatch)=>{
    if (scenario==='cancel') db.run("UPDATE assignment_watch SET phase='cancelled'");
    dispatch(); sent++;
    throw Error('ACK lost');
  });
  calls[1].answer('RESULT'); await tick();
  expect(sent).toBe(scenario==='lost'?1:0);
  if (scenario==='lost') {
    expect(db.query("SELECT state FROM request_steps WHERE kind='report'").values()).toEqual([['unknown']]);
    current.answer('DONE'); await tick();
    const restored=setup(Database.deserialize(db.serialize()));
    restored.sessions.resumePending(); await tick();
    expect(restored.calls).toHaveLength(0);
  } else {
    current.answer('NO_REPLY'); await tick();
    if (scenario==='other') {
      expect(calls[3].text).toContain('RESULT');
      calls[3].start(); calls[3].answer('DONE'); await tick();
    } else expect(calls).toHaveLength(2);
  }
});
