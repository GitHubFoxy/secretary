// Очередь видна на самом сообщении: обычное ждёт конца хода, срочное уходит сразу.
// Кнопка «Отправить сейчас» — явный способ продвинуть обычное сообщение, доступный без задержки.

// Подпись на сообщении в очереди: срочное уже прерывает ход, обычное ждёт ответа.
// Сообщение текущего хода (delivering) уже отправляется и не ждёт ответа.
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
