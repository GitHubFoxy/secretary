import { reportPattern } from '../../server/report.js';

// Host queues incoming worker reports alongside outgoing messages.
export function splitQueue(items, status) {
  const reports = [], waiting = [];
  for (const item of items) {
    const paused = status === 'interrupted' && !item.delivering;
    const sendNow = !item.retrying && (paused || shouldShowSendNow(item));
    const report = reportPattern.exec(item.text);
    const key = 'pending:' + item.id;
    if (report) {
      reports.push({
        key, kind:'report', text:report[4],
        report:{id:Number(report[1]), harness:report[2], folder:report[3]},
        queueId:sendNow ? item.id : null,
      });
      continue;
    }
    waiting.push({
      key, id:item.id, text:item.text, images:[...(item.images ?? []), ...(item.files ?? [])],
      sendNow,
      caption:item.retrying ? 'Автоматический повтор…' : paused ? 'Отправка приостановлена' : item.urgent || item.delivering || status === 'running'
        ? queuedCaption(item.urgent, item.delivering)
        : 'Ожидает отправки',
    });
  }
  return { reports, waiting };
}

export function queuedCaption(urgent, delivering = false) {
  return urgent || delivering ? 'Отправляется…' : 'После текущего ответа';
}

// Срочные и уже отправляемые не дублируем: они и так идут следующими.
export function shouldShowSendNow({ urgent, delivering } = {}) {
  return !urgent && !delivering;
}

// Общий индикатор «Пишет ответ…/Думает…» не дублируем рядом с ожидающим сообщением:
// пока есть неотправленное (готовится или в очереди), статуса на нём достаточно.
export function shouldShowActivity({ sessionStatus, live, pendingCount } = {}) {
  if (sessionStatus !== 'running') return false;
  if (live) return false;
  return !(Number(pendingCount) > 0);
}
