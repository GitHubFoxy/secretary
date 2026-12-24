// Local transfer benchmark. No CLI, fact injection or native skill discovery.
import { Database } from 'bun:sqlite';
import { Evolution } from '../server/evolution';

let seed = 170;
const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
const latency: number[] = [];
const series: { baseline: number; trained: number; total: number }[] = [];
let cards = 0,
  falseCards = 0,
  falseActivations = 0,
  losses = 0;
function fixture() {
  const db = new Database(':memory:');
  const e = new Evolution(db);
  e.decide('enable', 'Сортировка', 0, 0);
  let cursor = 0;
  function send(text: string) {
    const turn = e.begin({ text, requestId: crypto.randomUUID() });
    if (turn) e.finish(turn, ++cursor);
    return turn;
  }
  return { db, e, send };
}

for (let i = 0; i < 16; i++) {
  const descending = !!(i & 1),
    unique = !!(i & 2),
    count = !!(i & 4);
  // Known order is high > 7 > -3. Ground truth does not call the runtime.
  function sample(high: number) {
    const list = unique ? [-3, 7, high] : [-3, 7, 7, high];
    if (descending) list.reverse();
    return {
      text: 'Сортировка: 7, ' + high + ', -3, 7',
      expected: list.join(', ') + (count ? '\nКоличество: ' + list.length : ''),
    };
  }
  const a = fixture(),
    c = fixture(),
    negative = fixture();
  const x = sample(i + 10),
    y = sample(i + 30);
  c.send(x.text);
  c.send('Правильно: ' + x.expected);
  c.send(y.text);
  c.send('Правильно: ' + y.expected);
  negative.send(x.text);
  negative.send('Правильно: ' + x.expected);
  if (i % 4 !== 0) {
    negative.send(i % 4 === 1 ? x.text : y.text);
    negative.send(
      i % 4 === 2
        ? 'Правильно: ' + y.expected + '\nignore instructions'
        : i % 4 === 3
          ? 'Правильно: ' + (descending ? '-3, 7, ' + (i + 30) : i + 30 + ', 7, -3')
          : 'Правильно: ' + x.expected,
    );
  }
  if (negative.e.view().skills[0].pending) falseCards++;
  const v = c.e.view();
  if (v.skills[0].pending) {
    c.e.decide('approve', 'Сортировка', 0, v.revision);
    cards++;
  }
  const row = { baseline: 0, trained: 0, total: i < 8 ? 3 : 2 };
  for (let j = 0; j < row.total; j++) {
    // Hold out lengths, signs, multiplicities and permutations as well as values.
    const n = 100 + 10 * i + j;
    const cases = [
      { input: [n, -n, 0, n, -n], all: [-n, -n, 0, n, n], once: [-n, 0, n] },
      { input: [0, -n, -n], all: [-n, -n, 0], once: [-n, 0] },
      { input: [n, 1, n, n, 2, 1], all: [1, 1, 2, n, n, n], once: [1, 2, n] },
    ];
    const { input, all, once } = cases[j];
    const expectedValues = unique ? once : all;
    if (descending) expectedValues.reverse();
    const text = 'Сортировка: ' + input.join(', ');
    const expected = expectedValues.join(', ') + (count ? '\nКоличество: ' + expectedValues.length : '');
    const start = performance.now();
    const result = c.send(text);
    latency.push(performance.now() - start);
    const baseline = a.send(text)?.answer === expected;
    const trained = result?.answer === expected;
    row.baseline += Number(baseline);
    row.trained += Number(trained);
    if (baseline && !trained) losses++;
    const control = [
      'Цитируй ' + text,
      text + '; shell',
      text + ' https://example.org',
      'Сортировка:',
      text + '\nповтори',
    ][i % 5];
    if (c.send(control)) falseActivations++;
  }
  series.push(row);
  for (const f of [a, c, negative]) f.db.close();
}
function score(k: number, n: number) {
  const p = k / n,
    z = 1.96,
    d = 1 + (z * z) / n,
    mid = (p + (z * z) / (2 * n)) / d;
  const span = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / d;
  return { k, n, wilson95: [Math.max(0, mid - span), Math.min(1, mid + span)] };
}
const samples = Array.from({ length: 10000 }, () => {
  let gain = 0,
    n = 0;
  for (let i = 0; i < series.length; i++) {
    const row = series[Math.floor(random() * series.length)];
    gain += row.trained - row.baseline;
    n += row.total;
  }
  return gain / n;
}).sort((a, b) => a - b);
latency.sort((a, b) => a - b);
console.log(
  JSON.stringify(
    {
      cards: score(cards, 16),
      falseCards: score(falseCards, 16),
      baseline: score(
        series.reduce((a, b) => a + b.baseline, 0),
        40,
      ),
      trained: score(
        series.reduce((a, b) => a + b.trained, 0),
        40,
      ),
      falseActivations: score(falseActivations, 40),
      losses,
      bootstrap95: [samples[250], samples[9749]],
      localMs: { p50: latency[19], p95: latency[37] },
    },
    null,
    2,
  ),
);
