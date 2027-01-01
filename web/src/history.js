function preserveReceipt(previous, message) {
  if (!previous || previous.kind !== message.kind) return message;
  if (message.kind === 'uncertain' && previous.agentReceived) return previous;
  const field = message.kind === 'user' ? 'acceptedAt' : 'seenAt';
  return previous[field] != null && message[field] == null ? {...message, [field]:previous[field]} : message;
}

export function mergeHistory(current, page, lastCursor, refreshedCalls = []) {
  const overlap = lastCursor !== undefined && page.some(message => message.cursor === lastCursor);
  const retained = overlap ? current : current.filter(message => message.cursor > (page.at(-1)?.cursor ?? 0));
  const byCursor = new Map();
  const states = new Map(refreshedCalls.map(call => [call.callId, call]));
  for (let message of [...retained, ...page]) {
    const state = message.kind === 'call' && states.get(message.callId);
    if (state) message = {...message, ...state,
      durationMs:message.durationMs ?? state.durationMs,
      hasTurns:message.hasTurns || state.hasTurns};
    const previous = byCursor.get(message.cursor);
    // A reply committed while the page was loading cannot become empty again.
    if (message.kind === 'call' && previous?.hasTurns && !message.hasTurns) {
      byCursor.set(message.cursor, {...message, hasTurns:true, revision:previous.revision});
    } else byCursor.set(message.cursor ?? message, preserveReceipt(previous, message));
  }
  const messages = [...byCursor.values()];
  messages.sort((a, b) => a.cursor - b.cursor);
  return {messages, overlap};
}

export function insertVoices(history, voices, confirmed) {
  const messages = history.slice();
  for (const voice of voices) {
    if (confirmed?.has(voice.key)) continue;
    const index = messages.findIndex(message => message.cursor > voice.afterCursor);
    messages.splice(index < 0 ? messages.length : index, 0, voice);
  }
  return messages;
}

export function mergeApprovals(history, activeSecrets = []) {
  const kinds = ['sudo', 'skill', 'secret'];
  const active = new Map(activeSecrets.map(item => [item.id, item]));
  return history.filter(m => !kinds.includes(m.kind) || !m.status).map(m => {
    const result = history.findLast(e => e.kind === m.kind && e.id === m.id && e.status);
    if (m.kind !== 'secret') return {...m, status:result?.status};
    const snapshot = result ? undefined : active.get(m.id);
    return {...m, ...(snapshot ? {name:snapshot.name, reason:snapshot.reason, replace:snapshot.replace, status:undefined} : {status:result?.status})};
  }).filter(m => m.kind !== 'secret' || !!active.has(m.id) || !!m.status);
}

export function isNewLiveMessage(history, message) {
  return message.cursor === undefined || !history.some(item => item.cursor === message.cursor);
}

// Если Host присылает текст ответа целиком по мере генерации, обновляем ту же реплику.
export function receiveMessage(history, message) {
  // Host e809d54 проецирует временный текст как пустую карточку приложения.
  if (message.kind === 'agent' && message.cursor === undefined && message.preview && !message.preview.url && !message.preview.id && !message.text) return history;
  if (isNewLiveMessage(history, message)) {
    if (!Number.isSafeInteger(message.cursor)) return [...history, message];
    const index = history.findIndex(item => Number.isSafeInteger(item.cursor) && item.cursor > message.cursor);
    if (index < 0) return [...history, message];
    const next = history.slice();
    next.splice(index, 0, message);
    return next;
  }
  if (message.kind === 'uncertain' && message.agentReceived) {
    return history.map(item => item.cursor === message.cursor && item.kind === 'uncertain' &&
      item.clientMessageId === message.clientMessageId ? message : item);
  }
  if (message.kind === 'user' && Number.isFinite(message.acceptedAt)) {
    return history.map(item => item.cursor === message.cursor && item.kind === 'user' ? {...item, acceptedAt:message.acceptedAt} : item);
  }
  if (message.kind !== 'agent' && message.kind !== 'call') return history;
  return history.map(item => item.cursor === message.cursor && item.kind === message.kind ? preserveReceipt(item, message) : item);
}

export function uniqueMessages(history) {
  const ids = new Set();
  const accepted = new Set(history.filter(m => m.kind === 'user').map(m => m.clientMessageId));
  return history.filter(({clientMessageId,kind}) => {
    if (clientMessageId && kind === 'uncertain' && accepted.has(clientMessageId)) return false;
    if (!clientMessageId) return true;
    if (ids.has(clientMessageId)) return false;
    ids.add(clientMessageId);
    return true;
  });
}

export function deliveryRows(accepted, queue, local) {
  const rows = new Map();
  for (const item of queue) {
    const key = item.clientMessageId || item.key;
    if (!accepted.has(key)) rows.set(key, {...item, key});
  }
  for (const item of local) {
    if (!accepted.has(item.id) && !rows.has(item.id)) rows.set(item.id, {...item, kind:'preparing', key:item.id});
  }
  return [...rows.values()];
}

// An ACK can replace a local row while another chat is open. Keep the order
// until the last local send settles, without moving unrelated history rows.
export function createSendOrder() {
  const sessions = new Map();
  return (session, rows, local, loaded) => {
    if (!local.length) {
      if (loaded) sessions.delete(session);
      return rows;
    }
    const order = sessions.get(session) ?? new Map();
    for (const item of local) {
      if (item.localOrder != null) order.set(item.key, item.localOrder);
    }
    sessions.set(session, order);
    if (order.size < 2) return rows;
    const sends = rows.filter(row => order.has(row.key));
    sends.sort((a, b) => order.get(a.key) - order.get(b.key));
    let index = 0;
    return rows.map(row => order.has(row.key) ? sends[index++] : row);
  };
}
