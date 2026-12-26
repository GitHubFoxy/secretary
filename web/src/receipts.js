export function receipt(message) {
  const outgoing = message.kind === 'user' || message.acknowledged;
  const at = outgoing ? message.acceptedAt : message.seenAt;
  const confirmed = Number.isFinite(at);
  const label = outgoing
    ? confirmed ? 'Агент принял сообщение' : 'Сохранено на Host. Принятие агентом не подтверждено'
    : confirmed ? 'Вы просмотрели ответ' : 'Просмотр не подтверждён';
  const time = Number.isFinite(message.time) ? message.time : confirmed ? at : null;
  return {confirmed, label, time, at:confirmed ? at : null};
}

// A broadcast can precede the live message or arrive during a history request.
export function replyReceipts() {
  const marks = new Map();
  return {
    clear() { marks.clear(); },
    record(id, cursor, seenAt) {
      marks.set(id + ':' + cursor, seenAt);
      if (marks.size > 1024) marks.delete(marks.keys().next().value);
    },
    apply(id, message) {
      if (message.kind !== 'agent' && message.kind !== 'error') return message;
      const seenAt = marks.get(id + ':' + message.cursor);
      return seenAt == null || message.seenAt != null ? message : {...message, seenAt};
    },
  };
}
