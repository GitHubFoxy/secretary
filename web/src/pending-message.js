import { retryActions } from './retry.js';

function inlineDelivery(item, status, remote) {
  if (item.retry || !item.clientMessageId || item.report || item.system || item.uncertain || item.retrying ||
      (status === 'interrupted' && !item.delivering)) return;
  if (item.delivering && (!item.mode || item.ownerInput)) return 'Передаётся…';
  // Remote queues retain their cancellation control.
  if (remote) return;
  if ((!item.mode || item.mode === 'steer') && (item.images?.length || item.files?.length))
    return item.delivering ? 'Передаётся…' : 'В очереди';
  if (item.ownerInput && item.mode === 'steer') return 'В очереди · ожидает передачи';
  if (!item.mode && status === 'idle') return 'Ожидает отправки';
}

// Host queues incoming worker reports alongside outgoing messages.
export function splitQueue(items, status, failedIds = new Set(), remote = false) {
  const reports = [], waiting = [], inline = [];
  for (const item of items) {
    const retry = status === 'interrupted' && !item.delivering;
    const sendNow = shouldShowSendNow({...item, sessionStatus:status});
    const caption = pendingCaption(item, status, retry, failedIds);
    const key = 'pending:' + item.id;
    if (item.report) {
      reports.push({
        key, kind:'report', text:item.reportText ?? item.text, report:item.report,
        queueId:item.id, sendNow:item.retry ? false : sendNow, caption:item.mode ? caption : null,
      });
      if (!item.retry) continue;
    }
    const deliveryLabel = inlineDelivery(item, status, remote);
    if (deliveryLabel) {
      inline.push({kind:'user', ...(item.receivedAt != null ? {receivedAt:item.receivedAt} : {}), key:item.clientMessageId, text:item.text, deliveryLabel,
        images:[...(item.images ?? []), ...(item.files ?? [])]});
      continue;
    }
    const files = item.files ?? [];
    const previews = (item.images ?? []).filter(image =>
      image.originalId == null || !files.some(file => file.id === image.originalId));
    waiting.push({
      ...(item.clientMessageId && !item.report && !item.uncertain ? {acknowledged:true, receivedAt:item.receivedAt} : {}),
      retry, ...retryActions(item), delivering:item.delivering,
      key, id:item.id, text:item.report ? "Отчёт #" + item.report.id : item.text, images:[...previews, ...files],
      sendNow, caption, mode:item.mode,
    });
  }
  return { reports, waiting, inline };
}

function pendingCaption(item, status, retry, failedIds) {
  if (item.uncertain) return 'Нет подтверждения доставки. Проверьте результат';
  if (item.retrying) return 'Автоматический повтор…';
  if (retry) return failedIds.has(item.clientMessageId) ? 'Не удалось отправить' : 'Отправка приостановлена';
  if (item.mode && item.delivering) return 'Передаётся…';
  if (status === 'running') {
    if (item.mode === 'interrupt') return 'Ждёт прерывания хода';
    if (item.mode === 'steer') return item.ownerInput ? 'Ожидает передачи' : 'Ждёт ближайшего шага';
    if (item.mode === 'follow_up') return 'Ждёт окончания хода';
  }
  if (item.mode) return 'Ожидает отправки';
  return item.urgent || item.delivering || status === 'running'
    ? queuedCaption(item.urgent, item.delivering)
    : 'Ожидает отправки';
}

export function queuedCaption(urgent, delivering = false) {
  return urgent || delivering ? 'Отправляется…' : 'Ждёт завершения хода';
}

// Срочные и уже отправляемые не дублируем: они и так идут следующими.
export function shouldShowSendNow({ mode, urgent, delivering, retrying, uncertain, retry, jobUntil, sessionStatus } = {}) {
  if (delivering || retrying || uncertain || jobUntil || retry?.automatic) return false;
  return sessionStatus === 'interrupted' || (!mode && !urgent);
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
  if (!item.remote && item.uploadedCount != null && item.uploadedCount < item.images.length)
    return item.images.length === 1 ? 'Загрузка…' : `Загрузка · ${item.uploadedCount}/${item.images.length}`;
  if (item.uploadedCount != null) return 'Ожидает отправки…';
  return item.images?.length ? 'Подготовка вложений…' : 'Ожидает отправки…';
}
