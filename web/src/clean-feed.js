import {retryActions} from './retry.js';
import {mergeApprovals} from './history.js';

const approvals = new Set(['secret', 'skill', 'sudo']);
const ownerKinds = new Set(['user', 'uncertain', 'cancelled']);

export function isCleanMessage(m) {
  if (m.cleanVisible !== true || m.report || m.reportId || m.reportText != null ||
      m.system || m.service || m.progress) return false;
  if (approvals.has(m.kind)) return true;
  if (m.kind === 'error') return Array.isArray(m.clientMessageIds) && m.clientMessageIds.length > 0;
  return (ownerKinds.has(m.kind) || m.kind === 'agent') && !!(m.text || m.files?.length || m.images?.length);
}

export function cleanFailures(history, dismissed) {
  return history.filter(m => m.kind === 'error' && isCleanMessage(m) && Number.isSafeInteger(m.cursor) &&
    typeof m.text === 'string' && m.text.trim() && !dismissed.has(m.cursor)).reverse();
}

export function cleanMessages(history, active, local, sessionId, rejected = new Set()) {
  // A queue item is never proof of authorship. Local sends are the only exception
  // to the Host marker, until their own message arrives through history or WS.
  const rows = [], seen = new Set();
  for (const m of mergeApprovals(history.filter(isCleanMessage), active)) {
    const owner = ownerKinds.has(m.kind);
    const key = owner && m.clientMessageId || `${sessionId}:${m.cursor}`;
    if (seen.has(key)) continue;
    if (approvals.has(m.kind)) {
      if (m.status || rejected.has(`${m.kind}:${m.id}`)) continue;
      rows.push({...m, key});
    } else if (owner || m.kind === 'agent') {
      rows.push({...m, key, preview:undefined, deliveryLabel:undefined,
        images:[...(m.images ?? []), ...(m.files ?? [])]});
    } else continue;
    seen.add(key);
  }
  for (const m of local) {
    if (!['preparing', 'voice', 'user'].includes(m.kind) || !m.key || seen.has(m.key) || m.speech || m.report || m.system) continue;
    seen.add(m.key);
    rows.push({...m, deliveryLabel:undefined, cleanLocal:true, ...(m.error && {
      error:m.uncertain ? 'Доставка не подтверждена. Проверьте историю перед повтором.' : 'Не удалось отправить сообщение.',
    })});
  }
  return rows;
}

// Never render queue text. A failed retry can only be cancelled for a visible owner send.
export function cancellableRetries(queue, messages, offer) {
  const ids = new Set(messages.filter(m => m.cleanLocal || m.kind === 'user').map(m => m.key));
  return queue.filter(item => item.clientMessageId && ids.has(item.clientMessageId) &&
    !item.report && !item.system && offer?.queueId !== item.id && retryActions(item).cancellable)
    .map(item => item.id);
}
