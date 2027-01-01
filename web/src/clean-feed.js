import {retryActions} from './retry.js';
import {mergeApprovals} from './history.js';

const approvals = new Set(['secret', 'skill', 'sudo']);
const ownerKinds = new Set(['user', 'uncertain', 'cancelled']);

export function isCleanMessage(m) {
  if (m.cleanVisible !== true || m.report || m.reportId || m.reportText != null ||
      m.system || m.service || m.progress) return false;
  if (m.kind === 'visual') return typeof m.title === 'string' && !!m.title.trim() &&
    typeof m.html === 'string' && !!m.html.trim();
  if (approvals.has(m.kind)) return true;
  if (m.kind === 'error') return Array.isArray(m.clientMessageIds) && m.clientMessageIds.length > 0;
  return (ownerKinds.has(m.kind) || m.kind === 'agent') && !!(m.text || m.files?.length || m.images?.length);
}

// Only quote plain owner text already shown in this chat. Never use queue or error metadata.
export function failureLabels(messages) {
  const labels = new Map();
  for (const m of messages) {
    if (m.kind !== 'user' || !isCleanMessage(m) || !m.clientMessageId ||
        typeof m.text !== 'string' || m.images?.some(image => image.video)) continue;
    const line = m.text.split(/[\r\n]/, 1)[0].trim();
    if (!/^[\p{L}\p{M}\d .,!?«»’'—–-]+$/u.test(line) || /\d{5}|[a-z\d-]{20}/i.test(line)) continue;
    const chars = Array.from(line);
    labels.set(m.clientMessageId, chars.length > 44 ? chars.slice(0, 43).join('') + '…' : line);
  }
  return labels;
}

export function failureKey(event) {
  return JSON.stringify([event.cursor, ...event.clientMessageIds]);
}

export function failureDismissals(host, profile, storage) {
  const key = host && profile ? JSON.stringify(['closed-errors', host, profile]) : null;
  const closed = new Set();
  function restore() {
    if (!key) return;
    try {
      const saved = JSON.parse((storage ?? localStorage).getItem(key));
      if (Array.isArray(saved)) for (const id of saved) if (typeof id === 'string') closed.add(id);
    } catch { /* Storage can be disabled. Keep in-memory dismissals. */ }
  }
  restore();
  return {key, closed, close(items) {
    restore();
    for (const item of items) closed.add(failureKey(item));
    if (key) {
      try { (storage ?? localStorage).setItem(key, JSON.stringify([...closed])); }
      catch { /* Still dismiss for this session. */ }
    }
  }};
}

export function cleanFailures(history, dismissed) {
  return history.filter(m => m.kind === 'error' && isCleanMessage(m) && Number.isSafeInteger(m.cursor) &&
    typeof m.text === 'string' && m.text.trim() && !dismissed.has(failureKey(m))).reverse();
}

// Keep the place of the first local render when the WS echo replaces its contents.
export function createCleanTimeline() {
  const positions = new Map();
  return (rows, pending) => {
    for (const item of pending) {
      if (!positions.has(item.key)) positions.set(item.key, item.afterCursor ?? rows.at(-1)?.cursor ?? 0);
    }
    const items = new Map([...pending, ...rows].map(item => [item.key, item]));
    const anchored = [];
    for (const [key, afterCursor] of positions) {
      if (items.has(key)) anchored.push({...items.get(key), afterCursor});
      else positions.delete(key);
    }
    anchored.sort((a, b) => a.afterCursor - b.afterCursor);
    const messages = [];
    let index = 0;
    for (const row of rows) {
      if (positions.has(row.key)) continue;
      while (index < anchored.length && anchored[index].afterCursor < row.cursor) messages.push(anchored[index++]);
      messages.push(row);
    }
    return messages.concat(anchored.slice(index));
  };
}

export function cleanMessages(history, active, local, sessionId, rejected = new Set(), timeline = createCleanTimeline(sessionId), historyLoaded = true) {
  // A temporary empty history would anchor pending sends before the first real row.
  if (!historyLoaded) return [];
  // A queue item is never proof of authorship. Local sends are the only exception
  // to the Host marker, until their own message arrives through history or WS.
  const rows = [], seen = new Set();
  for (const m of mergeApprovals(history.filter(isCleanMessage), active)) {
    const owner = ownerKinds.has(m.kind);
    const key = owner && m.clientMessageId || `${sessionId}:${m.cursor}`;
    if (seen.has(key)) continue;
    if (m.kind === 'visual') {
      rows.push({kind:m.kind, key, cursor:m.cursor, title:m.title, html:m.html, cleanVisible:true});
    } else if (approvals.has(m.kind)) {
      if (m.status || rejected.has(`${m.kind}:${m.id}`)) continue;
      rows.push({...m, key});
    } else if (owner || m.kind === 'agent') {
      rows.push({...m, key, preview:undefined, deliveryLabel:undefined,
        images:[...(m.images ?? []), ...(m.files ?? [])]});
    } else continue;
    seen.add(key);
  }
  const pending = [];
  for (const m of local) {
    if (!['preparing', 'voice', 'user'].includes(m.kind) || !m.key || seen.has(m.key) || m.speech || m.report || m.system) continue;
    seen.add(m.key);
    pending.push({...m, deliveryLabel:undefined, cleanLocal:true, ...(m.error && {
      error:m.uncertain ? 'Доставка не подтверждена. Проверьте историю перед повтором.' : 'Не удалось отправить сообщение.',
    })});
  }
  // Voice and text are stored separately. Rebuild their shared submission order
  // after navigation and anchor against loaded history, not the old voice cursor.
  pending.sort((a, b) => (a.localOrder ?? 0) - (b.localOrder ?? 0));
  for (const item of pending) if (item.localOrder != null) delete item.afterCursor;
  return timeline(rows, pending);
}

// Never render queue text. A failed retry can only be cancelled for a visible owner send.
export function cancellableRetries(queue, messages, offer) {
  const ids = new Set(messages.filter(m => m.cleanLocal || m.kind === 'user').map(m => m.key));
  return queue.filter(item => item.clientMessageId && ids.has(item.clientMessageId) &&
    !item.report && !item.system && offer?.queueId !== item.id && retryActions(item).cancellable)
    .map(item => item.id);
}

// An ACK only confirms admission to the Host queue. Another chat cannot
// reconcile this local row against the owner's history.
export function retainCleanSend(sessionId, selected, experimental, connected) {
  return experimental && sessionId === 1 && (selected !== sessionId || !connected);
}

// A transient receipt belongs to the accepted request, never to the persisted conversation.
export function withAcceptance(rows, liveId, connected) {
  const last = rows.at(-1);
  if (!connected || !last?.key || last.key !== liveId || last.error || last.uncertain) return rows;
  const accepted = last.cleanLocal ? last.acknowledged && ['preparing','user','voice'].includes(last.kind)
    : last.kind === 'user';
  return accepted ? [...rows, {kind:'activity', key:'accepted:'+last.key, text:'Ок'}] : rows;
}
