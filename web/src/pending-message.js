import { reportPattern } from '../../server/report.js';

// Host queues incoming worker reports alongside outgoing messages.
export function splitQueue(items, status, failedIds = new Set()) {
  const reports = [], waiting = [];
  for (const item of items) {
    const retry = status === 'interrupted' && !item.delivering;
    const sendNow = !item.retrying && shouldShowSendNow({...item, sessionStatus:status});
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
      retry, delivering:item.delivering,
      key, id:item.id, text:item.text, images:[...(item.images ?? []), ...(item.files ?? [])],
      sendNow,
      caption:item.retrying ? 'Автоматический повтор…' : retry ? (failedIds.has(item.clientMessageId) ? 'Не удалось отправить' : 'Отправка приостановлена')
        : item.urgent || item.delivering || status === 'running'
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
export function shouldShowSendNow({ urgent, delivering, sessionStatus } = {}) {
  return (!urgent || sessionStatus === 'interrupted') && !delivering;
}

// Общий индикатор «Пишет ответ…/Думает…» не дублируем рядом с ожидающим сообщением:
// пока есть неотправленное (готовится или в очереди), статуса на нём достаточно.
export function shouldShowActivity({ sessionStatus, live, pendingCount } = {}) {
  if (sessionStatus !== 'running') return false;
  if (live) return false;
  return !(Number(pendingCount) > 0);
}

export function deliveryCaption(item, online) {
  if (item.error && item.uncertain && item.canRetry) return 'Нет подтверждения. Можно повторить без дубля.';
  if (item.error) return item.error;
  if (item.acknowledged) return 'Принято сервером';
  if (!online) return item.dispatching ? 'Проверю доставку после подключения' : 'В очереди на устройстве';
  if (item.dispatching) return 'Жду подтверждения…';
  return item.images?.length ? 'Подготовка вложений…' : 'Ожидает отправки…';
}
