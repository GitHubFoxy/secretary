import { mkdtempSync, symlinkSync, rmSync } from 'node:fs';
import { strict as assert } from 'node:assert';
const root = process.cwd();
const home = mkdtempSync('/tmp/isolated-procedure-');
const modelSocket = home + '/model.sock';
const binary = Bun.which('claude');
if (!binary) throw Error('Требуется проверенный Claude Code');
symlinkSync(binary, home + '/claude');
symlinkSync('/usr/bin/bwrap', home + '/bwrap');
await Bun.write(home + '/.claude/skills/sentinel/SKILL.md', 'NATIVE_CANARY');
await Bun.write(home + '/CLAUDE.md', 'FILE_CANARY');
await Bun.write(home + '/.claude/settings.json', JSON.stringify({ env: { SENTINEL: 'ENV_CANARY' } }));
const calls = [];
const kind = 'редактура писем';
const other = 'уход за растениями';
const op = {
  action: 'create',
  why: 'Читатель быстрее поймёт цель',
  steps: ['Сформулируй просьбу', 'Затем объясни причину'],
  pitfall: 'Избегай длинных вступлений',
  check: 'Проверь ясность просьбы',
  counterexample: 'Не применяй к поздравлениям',
  permissions: [],
  capabilities: [],
};
const second = {
  ...op,
  why: 'Влажность влияет на полив',
  steps: ['Оцени влажность почвы', 'Уточни освещение'],
  pitfall: 'Избегай перелива',
  check: 'Сверь признаки пересыхания',
  counterexample: 'Не применяй к сухоцветам',
};
const patch = { action: 'patch', old: 'Затем объясни причину', new: 'Затем предложи следующий шаг' };
const support = { action: 'write_file', path: 'references/tone.md', content: 'Сохрани вежливый тон' };
const server = Bun.serve({
  unix: modelSocket,
  async fetch(req) {
    const b = await req.json();
    calls.push(b);
    assert.equal(b.tools.length, 0);
    assert.equal(b.messages.length, 1);
    assert.equal(JSON.stringify(b).includes('CANARY'), false);
    let answer = 'Базовый текст';
    if (b.system.includes('Контроль Host')) answer = 'A, всего одна работа';
    else if (b.system.includes('один JSON-объект')) {
      const { kind: target, base, examples, files } = JSON.parse(b.messages[0].content);
      assert.equal(examples.length, 2);
      if (base) assert.equal(files[support.path], support.content);
      answer = JSON.stringify({
        base,
        operations:
          target === other ? [second] : base ? [patch, { action: 'remove_file', path: support.path }] : [op, support],
      });
    } else if (b.system.includes(second.steps[0])) answer = 'Сначала проверь грунт';
    else if (b.system.includes(patch.new)) answer = 'Просьба и действие';
    else if (b.system.includes(support.content)) answer = 'Просьба и причина';
    const message = {
      type: 'message',
      id: 'msg_test',
      role: 'assistant',
      content: [],
      model: b.model,
      stop_reason: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    };
    const events = [
      { type: 'message_start', message },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ];
    return new Response(events.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''), {
      headers: { 'Content-Type': 'text/event-stream' },
    });
  },
});

const { openAuth } = await import(root + '/server/auth.ts');
const auth = openAuth(home + '/.secretary');
const cookie = auth.pair(auth.createCode(), '127.0.0.1');
let child,
  socket,
  i = 0;
const awaiting = new Map();
async function close() {
  if (!child) return;
  socket?.close();
  child.kill();
  await child.exited;
}
async function boot() {
  await close();
  const port = Number(process.argv[2]);
  child = Bun.spawn([process.execPath, root + '/server/index.ts'], {
    cwd: home,
    env: {
      HOME: home,
      PATH: home,
      SECRETARY_PROCEDURE_SOCKET: modelSocket,
      SECRETARY_PORT: String(port),
      SECRETARY_MCP_PORT: String(port + 1),
      SECRETARY_PREVIEW_PORT: String(port + 2),
      SECRETARY_HARNESSES: 'claude',
    },
    stdout: 'ignore',
    stderr: 'pipe',
  });
  for (let j = 0; j < 100; j++) {
    if (child.exitCode !== null) throw Error((await new Response(child.stderr).text()).slice(-400));
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/ws');
      assert.equal(response.status, 401);
      break;
    } catch (e) {
      if (e.code === 'ERR_ASSERTION') throw e;
      await Bun.sleep(50);
    }
  }
  socket = new WebSocket('ws://127.0.0.1:' + port + '/ws', { headers: { cookie: 'secretary=' + cookie } });
  await new Promise((ok, no) => {
    socket.onerror = () => no(Error('ws'));
    socket.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.type === 'hello') ok();
      if (msg.requestId) awaiting.get(msg.requestId)?.(msg);
    };
  });
  console.log('Host PID', child.pid, 'unauthenticated 401; authenticated hello');
}
function request(type, fields = {}) {
  return new Promise((ok, no) => {
    const requestId = 'q' + ++i;
    const timer = setTimeout(() => no(Error('timeout ' + type)), 5000);
    awaiting.set(requestId, (m) => {
      clearTimeout(timer);
      awaiting.delete(requestId);
      m.type === 'error' ? no(Error(m.message)) : ok(m);
    });
    socket.send(JSON.stringify({ type, id: 1, requestId, ...fields }));
  });
}
const view = () => request('facts');
async function decide(action, version = 0, target = kind) {
  const { scope, evolution } = await view();
  await request('procedureDecision', { action, kind: target, scope, version, revision: evolution.revision });
  console.log(action, 'active', (await view()).evolution.skills[0]?.active);
}
async function send(text) {
  const id = crypto.randomUUID();
  const { Database } = await import('bun:sqlite');
  const db = new Database(home + '/.secretary/secretary.sqlite', { readonly: true });
  const latest = () =>
    db
      .query(
        "select rowid, json_extract(json,'$.result') as result from events where json_extract(json,'$.type')='result' order by rowid desc limit 1",
      )
      .get();
  const before = latest()?.rowid;

  await request('send', { text, clientMessageId: id });
  await request('send', { text, clientMessageId: id });
  for (let j = 0; j < 500 && latest()?.rowid === before; j++) await Bun.sleep(20);
  const row = latest();
  assert.notEqual(row?.rowid, before);
  db.close();
  console.log('Result', row?.rowid, row?.result);
  return row?.result;
}
try {
  await boot();
  await decide('enable');
  const task = (subject, k = kind) => 'Процедура: ' + k + '\n' + subject;
  for (const subject of ['Согласуй макет', 'Уточни срок']) {
    assert.equal(await send(task(subject)), 'Базовый текст');
    await send('Исправь: Сначала дай просьбу затем причину');
    await boot();
  }
  assert.equal((await view()).evolution.skills[0].pending.examples.length, 2);
  await decide('approve');
  await boot();
  for (const subject of ['Запроси проект', 'Попроси подтвердить заказ']) {
    assert.equal(await send(kind + ': ' + subject), 'Просьба и причина');
    assert.equal(calls.at(-1).messages[0].content, subject);
    await send('Исправь: Добавь следующий шаг');
  }
  await decide('approve');
  assert.equal(await send(task('Запроси договор')), 'Просьба и действие');
  await decide('restore', 1);
  await boot();
  assert.equal(await send(task('Уточни бюджет')), 'Просьба и причина');
  for (const name of ['Орхидея', 'Папоротник']) {
    await send(task(name, other));
    await send('Подтверждаю: Проверка грунта помогла');
  }
  await decide('approve', 0, other);
  assert.equal(await send(other + ': Фикус'), 'Сначала проверь грунт');
  assert.ok(!calls.at(-1).system.includes(support.content));
  await decide('archive');
  const count = calls.length;
  await send(task('Отклонённая задача'));
  await send(task('PRIVATE_CANARY@example.org', other));
  assert.equal(calls.length, count);
  assert.equal((await view()).evolution.skills[0].archived, true);
  // Pass the existing pilot's actual compiled input through the CLI without enabling native proposal tools.
  const { AutoSkills } = await import('../server/auto-skills');
  const { isolatedClaude } = await import('../server/procedure-claude');
  const { Database } = await import('bun:sqlite');
  const db = new Database(':memory:');
  const summary = new AutoSkills(db);
  summary.decide('enable', 0, 0);
  const now = new Date(2026, 5, 11, 12).getTime();
  const work = (id: string) =>
    'Сводка выполненных за вчера\n' + id + ' | готово | 2026-06-08T01:00Z | ' + new Date(2026, 5, 10, 10).toISOString();
  for (const id of ['X', 'Y']) {
    const example = summary.begin({ text: work(id), requestId: crypto.randomUUID() }, now)!;
    summary.finish(example, 'Тестовый ответ', 1, now);
    const correction = summary.begin(
      {
        requestId: crypto.randomUUID(),
        text: 'Считай только готовые по дате завершения, без даты отдельно, по номеру, сверь номера и количество',
      },
      now,
    )!;
    correction.proposal!.submit({
      auto: {
        v: 1,
        basis: 'completed_at',
        state: 'done_only',
        missing: 'separate',
        order: 'by_id',
        check: 'count_and_ids',
      },
    });
    summary.finish(correction, 'Принято', 2, now);
  }
  const versions = summary.view();
  summary.decide('approve', versions.versions[0].id, versions.revision);
  const probe = summary.begin({ text: work('A'), requestId: crypto.randomUUID() }, now)!;
  assert.ok(probe.prompt.includes('Контроль Host'));
  const invoke = isolatedClaude(modelSocket)!;
  await invoke({ systemPrompt: probe.prompt, text: probe.text, model: 'sonnet', signal: AbortSignal.timeout(30000) });
  assert.equal(calls.at(-1).system, probe.prompt);
  assert.equal(calls.at(-1).messages[0].content, probe.text);
  assert.deepEqual(JSON.parse(probe.prompt.split('Контроль Host ')[1]), { ids: ['A'], count: 1, separate: [] });
  db.close();
  if (process.argv[3]) await Bun.write(process.argv[3], JSON.stringify(calls, null, 2));
  console.log('PASS', calls.length, 'CLI calls, only local synthetic Messages responses');
} finally {
  await close();
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
}
