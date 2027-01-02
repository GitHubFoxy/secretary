// bun scripts/bench-fast-knowledge.ts [число диалогов на режим]
// От Session.send до видимого ответа в чате. Без времени модели, сети и подготовки БД.
// Пять прогревочных диалогов на режим. Перцентили по успешным запросам (nearest rank).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Turn } from '../server/harness';

const n = Number(process.argv[2] ?? 100);
if (!Number.isSafeInteger(n) || n < 1) throw Error('Нужно положительное целое число пар');
const questions = ['Какая у меня завтра тренировка?', 'Откуда ты это знаешь?'];
const name = 'Mentor';
const now = Date.now();
const day = new Date(now + 86400000).toISOString().slice(0, 10);
const answer = 'Лёгкий бег 35 минут и растяжка 10 минут.';
const source = 'Учебный план тренировок Юпитер';
const entry = { day, answer, source };
const validUntil = new Date(now + 3600000).toISOString().replace('Z', '+00:00');

function stats(enabled: boolean, question: string) {
  return { enabled, question, ms: [] as number[], errors: 0, wrongRoute: 0, wrongAnswer: 0, secretary: 0, mentor: 0, reports: 0 };
}
const rows = [false, true].map(enabled => questions.map(q => stats(enabled, q)));

async function bench(home: string) {
  const { openDatabase } = await import('../server/database');
  const { Sessions } = await import('../server/sessions');
  const { dispatcherFor } = await import('../server/mcp-dispatcher');
  const { chatMessage, chatReport } = await import('../server/chat');
  const { grantKnowledge, publishKnowledge } = await import('../server/knowledge');

  async function pair(enabled: boolean, warmup: boolean) {
    const db = openDatabase(':memory:');
    try {
      let secretary = 0, mentor = 0, reports = 0;
      let replies: { text: string; at: number }[] = [];
      const turn: Turn = async (options, text) => {
        options.onSessionId(options.resumeId ?? crypto.randomUUID());
        options.onDispatching();
        options.onAccepted();
        let result: string;
        if (options.mcpRole === 'specialist') {
          if (!questions.includes(text)) throw Error('Mentor получил другой вопрос');
          mentor++;
          result = `${name} · ${day} · ${text===questions[0] ? answer : ''} Источник: ${source}`;
        } else {
          secretary++;
          const report = chatReport({}, text);
          if (report) {
            if (report.report.id !== specialist.id) throw Error('Отчёт другой Session');
            reports++;
            result = report.reportText;
          } else {
            const reauthorize = () => {
              if (!sessions.authorizeMcp(1, `Bearer ${options.mcpToken}`)) throw Error('Нет доступа к MCP');
            };
            reauthorize();
            const api = dispatcherFor(sessions, 1, {}, { reauthorize });
            await api.execute('send', { id: specialist.id, message: text });
            result = 'NO_REPLY';
          }
        }
        options.onEvent({ type: 'result', result });
        return true;
      };
      const sessions = new Sessions(db, {
        turns: { claude: turn }, checkModel: async () => {}, onChange() {},
        onEvent(session, event, cursor) {
          if (session.id !== 1 || !cursor) return;
          const message = chatMessage(event, '', session.id, db);
          if (message?.kind === 'agent') replies.push({ text: message.text, at: performance.now() });
        },
      });
      sessions.load(home);
      const specialist = await sessions.create({
        name, folder: join(home, 'mentor'), harness: 'claude', model: 'opus', reasoning: null,
      });
      const key = 'training';
      grantKnowledge(db, specialist.id, key, 'UTC', [questions[0]]);
      publishKnowledge(db, specialist.id, { key, expected: 0, entries: [entry], validUntil });
      sessions.setFastMode(enabled);

      const peer = ()=>{};
      for (const row of rows[Number(enabled)]) {
        secretary = mentor = reports = 0;
        replies = [];
        const session = sessions.get(1);
        const id = crypto.randomUUID();
        const start = performance.now();
        session.send(row.question, [], { inputFiles: [], clientMessageId: id, ownerInput: { peer } });
        // Дать завершиться цепочке микрозадач Session. Конец замера уже записан при публикации.
        await new Promise<void>(resolve => setImmediate(resolve));
        if (warmup) continue;
        row.secretary += secretary;
        row.mentor += mentor;
        row.reports += reports;
        const route = enabled
          ? secretary === 0 && mentor === 0 && reports === 0
          : secretary === 2 && mentor === 1 && reports === 1;
        const required = row.question===questions[0] ? [answer, source, name, day] : [source, name, day];
        const correct = replies.length === 1 && required.every(part => replies[0].text.includes(part));
        if (!route) row.wrongRoute++;
        if (!correct) row.wrongAnswer++;
        if (route && correct) row.ms.push(replies[0].at - start);
        else row.errors++;
      }
    } finally { db.close(); }
  }

  for (let i = -5; i < n; i++) {
    const first = i % 2 === 0;
    await pair(first, i < 0);
    await pair(!first, i < 0);
  }
}

// Импорт модулей сервера только после изоляции HOME.
const home = mkdtempSync(join(tmpdir(), 'bench-knowledge-'));
process.env.HOME = home;
try {
  await bench(home);
  for (const { ms, ...row } of rows.flat()) {
    ms.sort((a, b) => a - b);
    const percentile = (p: number) => ms.length ? +ms[Math.ceil(ms.length * p) - 1].toFixed(3) : null;
    console.log(JSON.stringify({ ...row, n, ok: ms.length, p50_ms: percentile(.5), p95_ms: percentile(.95) }));
    if (row.errors) process.exitCode = 1;
  }
} finally { rmSync(home, { recursive: true, force: true }); }
