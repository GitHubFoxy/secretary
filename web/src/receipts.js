export function receipt(message) {
  const outgoing = message.kind === 'user' || message.acknowledged;
  const at = outgoing ? message.acceptedAt : message.seenAt;
  const confirmed = Number.isFinite(at);
  const label = outgoing
    ? confirmed ? 'Агент принял сообщение' : 'Сохранено на Host. Принятие агентом не подтверждено'
    : confirmed ? 'Вы просмотрели ответ' : 'Просмотр не подтверждён';
  const savedAt = outgoing ? message.savedAt ?? message.receivedAt ?? null : null;
  const time = message.timeMs ?? savedAt ?? (confirmed ? at : null);
  return {confirmed, label, time, savedAt, at:confirmed ? at : null};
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
