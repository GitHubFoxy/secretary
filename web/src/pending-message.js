// Host queues incoming worker reports alongside outgoing messages.
export function splitQueue(items, status, failedIds = new Set()) {
  const reports = [], waiting = [];
  for (const item of items) {
    const retry = status === 'interrupted' && !item.delivering;
    const sendNow = !item.retrying && shouldShowSendNow({...item, sessionStatus:status});
    const caption = pendingCaption(item, status, retry, failedIds);
    const key = 'pending:' + item.id;
    if (item.report) {
      reports.push({
        key, kind:'report', text:item.reportText ?? item.text, report:item.report,
        queueId:item.id, sendNow, caption:item.mode ? caption : null,
      });
      continue;
    }
    waiting.push({
      retry, delivering:item.delivering,
      key, id:item.id, text:item.text, images:[...(item.images ?? []), ...(item.files ?? [])],
      sendNow, caption, mode:item.mode,
    });
  }
  return { reports, waiting };
}

function pendingCaption(item, status, retry, failedIds) {
  if (item.uncertain) return 'Нет подтверждения доставки. Проверьте результат';
  if (item.retrying) return 'Автоматический повтор…';
  if (retry) return failedIds.has(item.clientMessageId) ? 'Не удалось отправить' : 'Отправка приостановлена';
  if (item.mode && item.delivering) return 'Передаётся…';
  if (status === 'running') {
    if (item.mode === 'interrupt') return 'Ждёт прерывания хода';
    if (item.mode === 'steer') return 'Ждёт ближайшего шага';
    if (item.mode === 'follow_up') return 'Ждёт окончания хода';
  }
  if (item.mode) return 'Ожидает отправки';
  return item.urgent || item.delivering || status === 'running'
    ? queuedCaption(item.urgent, item.delivering)
    : 'Ожидает отправки';
}

export function queuedCaption(urgent, delivering = false) {
  return urgent || delivering ? 'Отправляется…' : 'После текущего ответа';
}

// Срочные и уже отправляемые не дублируем: они и так идут следующими.
export function shouldShowSendNow({ mode, urgent, delivering, uncertain, sessionStatus } = {}) {
  if (uncertain) return false;
  if (mode) return sessionStatus === 'interrupted' && !delivering;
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
