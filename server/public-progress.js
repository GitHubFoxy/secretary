// Summaries can quote input. Only emit fixed labels for exact known headings.
const headings = [
  ['Проверяю состояние очереди', 'Checking queue status', 'Checking queue state'],
  ['Проверяю очередь', 'Checking the queue'],
  ['Проверяю состояние службы', 'Checking service status'],
  ['Проверяю подключение', 'Checking connection'],
  ['Проверяю список агентов', 'Checking the agent list'],
  ['Изучаю код', 'Reviewing code'],
  ['Проверяю изменения', 'Reviewing changes'],
  ['Запускаю тесты', 'Running tests'],
  ['Проверяю результаты тестов', 'Reviewing test results'],
  ['Изучаю документацию', 'Reviewing documentation'],
  ['Готовлю ответ', 'Preparing response'],
];

export function publicHeading(value) {
  if (typeof value !== 'string' || value.length > 2000) return;
  const heading = value.trim().split('\n', 1)[0].replace(/^\*\*([^*]+)\*\*$/, '$1')
    .trim().replace(/[.…]$/, '').toLowerCase();
  return headings.find(names => names.some(name => name.toLowerCase() === heading))?.[0];
}
