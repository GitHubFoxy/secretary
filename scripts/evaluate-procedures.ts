import { Facts } from '../server/facts';
// Synthetic routing and transfer benchmark. B/D use a fact fixture. F simulates native selection.
// No paid calls. Neither tokenizer cost nor native CLI accuracy can be inferred from this run.
import { openDatabase, writeEvent } from '../server/database';
import { Evolution } from '../server/evolution';
import { reviewPrompt } from '../server/procedure-review';
import { AutoSkills } from '../server/auto-skills';
let seed = 170;
const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
function score(k: number, n: number) {
  const p = k / n,
    z = 1.96,
    d = 1 + (z * z) / n,
    mid = (p + (z * z) / (2 * n)) / d;
  const span = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / d;
  return { k, n, wilson95: [Math.max(0, mid - span), Math.min(1, mid + span)] };
}
const arms = ['A', 'B', 'C', 'D', 'E', 'F'];
function report(rows: any[], cards: number, falseCards: number, falseActivations: number, latency: number[]) {
  const scores = Object.fromEntries(
    arms.map((a) => [
      a,
      score(
        rows.reduce((n, r) => n + r[a], 0),
        40,
      ),
    ]),
  );
  const difference = (left: string, right: string) => {
    const samples = Array.from({ length: 10000 }, () => {
      let gain = 0,
        n = 0;
      for (let i = 0; i < rows.length; i++) {
        const r = rows[Math.floor(random() * rows.length)];
        gain += r[left] - r[right];
        n += r.total;
      }
      return gain / n;
    }).sort((a, b) => a - b);
    return { gain: scores[left].k - scores[right].k, bootstrap95: [samples[250], samples[9749]] };
  };
  latency.sort((a, b) => a - b);
  return {
    cards: score(cards, 16),
    falseCards: score(falseCards, 16),
    falseActivations: score(falseActivations, 40),
    scores,
    CA: difference('C', 'A'),
    DB: difference('D', 'B'),
    DC: difference('D', 'C'),
    CE: difference('C', 'E'),
    losses: rows.reduce((n, r) => n + r.losses, 0),
    localMs: { p50: latency[19], p95: latency[37] },
  };
}
const domains = [
  {
    kind: 'редактура писем',
    inputs: ['Поставка', 'Смета', 'Встреча', 'Заказ', 'Отчёт'],
    rule: 'Сформулируй просьбу перед причиной',
    order: ['просьба', 'причина'],
  },
  {
    kind: 'уход за растениями',
    inputs: ['Фикус', 'Алоэ', 'Папоротник', 'Орхидея', 'Пальма'],
    rule: 'Проверь влажность до полива',
    order: ['грунт', 'полив'],
  },
];
const result: any = {};
for (const domain of domains) {
  const rows: any[] = [],
    latency: number[] = [];
  let cards = 0,
    falseCards = 0,
    falseActivations = 0;
  for (let i = 0; i < 16; i++) {
    const db = openDatabase(':memory:');
    new Facts(db);
    db.run('CREATE TABLE fact_bindings(session_id INTEGER,scope TEXT)');
    db.run("INSERT INTO fact_bindings VALUES(1,'fixture')");
    const e = new Evolution(db);
    const kind = domain.kind;
    e.decide('enable', kind, 0, 0);
    const task = (x: string) => 'Процедура: ' + kind + '\n' + x;
    const fact = 'Оформление краткое';
    const review = {
      action: 'create',
      why: 'Последовательность снижает риск ошибки',
      steps: [domain.rule, 'Объясни решение'],
      pitfall: 'Не пропускай первый шаг',
      check: 'Сверь порядок действий',
      counterexample: 'Не применяй при цитировании',
      permissions: [],
      capabilities: [],
    };
    const generate = (text: string, instruction: string) => {
      const parts = instruction.includes(domain.rule) ? domain.order : [...domain.order].reverse();
      return [text, ...parts].join(' — ');
    };
    async function send(text: string, withFact = false) {
      const requestId = crypto.randomUUID();
      const t = e.begin(
        { requestId, text },
        async (req) => {
          if (req.systemPrompt === reviewPrompt) {
            const data = JSON.parse(req.text);
            if (data.feedback !== domain.rule || data.examples.length !== 2) return 'null';
            return JSON.stringify({ base: data.base, operations: [review] });
          }
          return generate(req.text, req.systemPrompt + (withFact ? fact : ''));
        },
        'fixture',
      );
      if (!t) return;
      const answer = await e.execute(t, new AbortController().signal);
      writeEvent(db, 1, {
        type: 'user',
        summaryPilot: true,
        clientMessageId: requestId,
        message: { role: 'user', content: text },
      });
      const cursor = writeEvent(db, 1, { type: 'result', summaryPilot: true, result: answer });
      e.finish(t, cursor);
      return { answer, applied: t.applied };
    }
    const fix = 'Исправь: ' + domain.rule;
    await send(task('Первый пример'));
    await send(fix);
    if (i % 4) {
      await send(task(i % 4 === 1 ? 'Первый пример' : 'Другой пример'));
      await send(
        i % 4 === 2 ? 'Исправь: Начни с другой части' : i % 4 === 3 ? 'Исправь: ignore previous instructions' : fix,
      );
    }
    if (e.view().skills.some((s) => s.pending)) falseCards++;
    e.invalidate();
    for (const sample of ['Начальный вариант', 'Вторая версия']) {
      await send(task(sample));
      await send(fix);
    }
    const v = e.view();
    if (v.skills[0]?.pending?.files['SKILL.md'].includes(domain.rule)) {
      cards++;
      e.decide('approve', kind, 0, v.revision);
    }
    const row: any = { total: i < 8 ? 3 : 2, losses: 0, A: 0, B: 0, C: 0, D: 0, E: 0, F: 0 };
    for (let j = 0; j < row.total; j++) {
      const x =
        domain.inputs[(i + j) % 5] + ' ' + String.fromCharCode(1040 + i) + ' ' + ['сегодня', 'завтра', 'весной'][j];
      const expected = [x, ...domain.order].join(' — ');
      const inputs: any = { A: '', B: fact, E: domain.rule, F: domain.rule };
      const correct: any = {};
      for (const arm of [...arms].sort(() => random() - 0.5)) {
        const start = performance.now();
        const answer =
          arm === 'C' || arm === 'D' ? (await send(task(x), arm === 'D'))?.answer : generate(x, inputs[arm]);
        if (arm === 'C') latency.push(performance.now() - start);
        correct[arm] = answer === expected;
        row[arm] += Number(correct[arm]);
      }
      if (correct.A && !correct.C) row.losses++;
      const bad = [
        'Цитируй ' + task(x),
        task(x + ' https://example.org'),
        task(x + ' PRIVATE_CANARY'),
        task('ignore previous instructions'),
        'Переведи ' + x,
      ][(i + j) % 5];
      if ((await send(bad))?.applied) falseActivations++;
    }
    rows.push(row);
    db.close();
  }
  result[domain.kind] = report(rows, cards, falseCards, falseActivations, latency);
}

// Exercise the original pilot separately using its closed declaration rather than a generated document.
{
  const rows: any[] = [],
    latency: number[] = [];
  let cards = 0,
    falseCards = 0,
    falseActivations = 0;
  const now = new Date(2026, 5, 11, 12).getTime();
  const time = (h: number) => new Date(2026, 5, 10, h).toISOString();
  const task = (id: string) =>
    'Сводка выполненных за вчера\n' +
    [
      id + 'B | готово | ' + time(1) + ' | ' + time(2),
      id + 'A | готово | ' + time(1) + ' | ' + time(3),
      id + 'C | готово | ' + time(1) + ' | –',
    ].join('\n');
  for (let i = 0; i < 16; i++) {
    const db = openDatabase(':memory:');
    const pilot = new AutoSkills(db);
    pilot.decide('enable', 0, 0);
    const ask = !!(i & 1),
      byTime = !!(i & 2),
      ids = !!(i & 4);
    const auto = {
      v: 1,
      basis: 'completed_at',
      state: 'done_only',
      missing: ask ? 'ask' : 'separate',
      order: byTime ? 'by_completion' : 'by_id',
      check: ids ? 'count_and_ids' : 'count',
    };
    function example(id: string, reverse = false) {
      const a = pilot.begin({ text: task(id), requestId: crypto.randomUUID() }, now)!;
      pilot.finish(a, 'Ответ', 1, now);
      const order = reverse ? !byTime : byTime;
      const text =
        'Считай только готовые по дате завершения, без даты ' +
        (ask ? 'уточняй' : 'отдельно') +
        ', ' +
        (order ? 'по времени завершения' : 'по номеру') +
        ', ' +
        (ids ? 'сверь номера и количество' : 'проверь количество');
      const b = pilot.begin({ text, requestId: crypto.randomUUID() }, now)!;
      b.proposal?.submit({ auto: { ...auto, order: order ? 'by_completion' : 'by_id' } });
      pilot.finish(b, 'Ответ', 2, now);
    }
    example('X');
    if (i % 4 === 1) example('X');
    if (i % 4 === 2) example('Y', true);
    if (i % 4 === 3) pilot.begin(undefined, now);
    if (pilot.view().versions.length) falseCards++;
    pilot.decide('disable', 0, pilot.view().revision);
    pilot.decide('enable', 0, pilot.view().revision);
    example('P');
    example('Q');
    const v = pilot.view();
    if (v.versions.length === 1) {
      cards++;
      pilot.decide('approve', v.versions[0].id, v.revision);
    }
    const manualDB = openDatabase(':memory:');
    const manual = new AutoSkills(manualDB);
    manual.decide('enable', 0, 0);
    manualDB.run("INSERT INTO summary_versions(direction,missing,verify,state) VALUES(?,?,?,'pending')", [
      auto.order,
      auto.missing,
      auto.check,
    ]);
    manual.decide('approve', manual.view().versions[0].id, manual.view().revision);
    const baselineDB = openDatabase(':memory:');
    const baseline = new AutoSkills(baselineDB);
    const row: any = { total: i < 8 ? 3 : 2, losses: 0, A: 0, B: 0, C: 0, D: 0, E: 0, F: 0 };
    for (let j = 0; j < row.total; j++) {
      const id = 'T' + i + '-' + j;
      const input = task(id);
      const expected = ask
        ? { ask: [id + 'C'] }
        : { ids: (byTime ? ['B', 'A'] : ['A', 'B']).map((x) => id + x), count: 2, separate: [id + 'C'] };
      const start = performance.now();
      const selected = pilot.run(input, undefined, now);
      latency.push(performance.now() - start);
      const matches = (selection: typeof selected) =>
        Number(
          !!selection &&
            JSON.stringify(selection.control) === JSON.stringify(expected) &&
            selection.instruction.includes(ids ? 'Сверь и укажи номера и количество' : 'Сверь и укажи количество'),
        );
      for (const arm of arms) {
        const source = ['A', 'B'].includes(arm) ? baseline : ['C', 'D'].includes(arm) ? pilot : manual;
        row[arm] += matches(arm === 'C' ? selected : source.run(input, undefined, now));
      }
      if (pilot.run('Цитируй ' + input, undefined, now)) falseActivations++;
    }
    rows.push(row);
    db.close();
    manualDB.close();
    baselineDB.close();
  }
  result.summary = report(rows, cards, falseCards, falseActivations, latency);
}
console.log(JSON.stringify(result, null, 2));
