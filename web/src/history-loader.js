import { mergeHistory } from './history.js';
import { mergeOlder, needsInitialTopup, retryDelay } from './history-prefetch.js';

export function createHistoryLoader({selected, history, target, request, setQueue, loading, commit, position}) {
  let resumeCursor = position ? history().at(-1)?.cursor : undefined;
  let oldest = history()[0]?.cursor;
  let confirmed = false;
  let session = selected();
  const boundaries = new Map();
  let generation = 0, timer;

  function reset(position) {
    generation++;
    clearTimeout(timer);
    resumeCursor = position ? history().at(-1)?.cursor : undefined;
    const id = selected();
    if (id !== session) {
      session = id;
      const saved = boundaries.get(id);
      if (Number.isSafeInteger(saved)) {
        oldest = saved;
        confirmed = true;
      } else {
        oldest = history()[0]?.cursor;
        confirmed = false;
      }
    }
    loading(null);
  }

  function remember(messages, replace) {
    let earliest;
    for (const message of messages ?? []) {
      if (Number.isSafeInteger(message?.cursor) && (earliest === undefined || message.cursor < earliest)) earliest = message.cursor;
    }
    if (earliest === undefined) return;
    oldest = (replace || oldest === undefined) ? earliest : Math.min(oldest, earliest);
    confirmed = true;
    boundaries.set(session, oldest);
  }

  async function load(mode, attempt = 0) {
    clearTimeout(timer);
    const token = ++generation;
    const id = selected();
    const current = () => token === generation && selected() === id;
    const read = options => request({type:'read', id, ...options}, 15000);
    loading(mode);
    try {
      if (mode === 'older') {
        const before = oldest ?? history()[0]?.cursor;
        const page = await read({before});
        if (!current()) return;
        remember(page.messages);
        setQueue(page.queue);
        commit({messages:mergeOlder(history(), page.messages), hasMore:page.hasMore});
      } else if (mode === 'sync' && history().length) {
        const lastCursor = resumeCursor ?? history().at(-1)?.cursor;
        const refreshCalls = history().filter(m => m.kind === 'call' && (!m.hasTurns || m.durationMs == null)).map(m => m.callId);
        const uncertain = history().filter(m => m.kind === 'uncertain' && m.clientMessageId && !m.agentReceived).map(m => m.cursor);
        const first = await read({...(uncertain.length ? {refreshUncertain:uncertain.slice(-100)} : {}), refreshCalls:refreshCalls.length ? refreshCalls : undefined});
        if (!current()) return;
        // При восстановлении позиции сохраняем непрерывную историю до сохранённого курсора.
        const pages = [first.messages];
        let batch = first;
        while (resumeCursor !== undefined && batch.hasMore && batch.messages[0]?.cursor > lastCursor) {
          const before = batch.messages[0].cursor;
          batch = await read({before});
          if (!current()) return;
          if (!(batch.messages[0]?.cursor < before)) break;
          pages.push(batch.messages.filter(m => m.cursor >= lastCursor));
        }
        const serverMessages = pages.reverse().flat();
        const merged = mergeHistory(history(), serverMessages, lastCursor, first.refreshedCalls);
        if (first.deliveryUpdates?.length) {
          const updates = new Map(first.deliveryUpdates.map(m => [m.cursor,m]));
          merged.messages = merged.messages.flatMap(m => {
            const update = updates.get(m.cursor);
            if (m.kind !== 'uncertain' || m.agentReceived || !update || update.clientMessageId !== m.clientMessageId) return [m];
            return update.superseded ? [] : [{...m,...update}];
          });
        }
        remember(serverMessages, !merged.overlap || !confirmed);
        resumeCursor = undefined;
        setQueue(batch.queue);
        commit({messages:merged.messages, replace:!merged.overlap, hasMore:merged.overlap ? undefined : batch.hasMore});
      } else {
        const first = await read();
        if (!current()) return;
        setQueue(first.queue);
        let {messages, hasMore} = first;
        if (needsInitialTopup(messages, hasMore)) {
          const second = await read({before:messages[0].cursor});
          if (!current()) return;
          messages = mergeOlder(messages, second.messages);
          if (second.queue != null) setQueue(second.queue);
          hasMore = second.hasMore;
        }
        while (target() && hasMore && messages[0]?.cursor > target()) {
          const before = messages[0].cursor;
          const page = await read({before});
          if (!current()) return;
          if (!(page.messages[0]?.cursor < before)) break;
          messages = mergeOlder(messages, page.messages);
          hasMore = page.hasMore;
        }
        remember(messages, true);
        messages = mergeHistory(history(), messages).messages;
        commit({messages, hasMore, replace:true, missing:target() && !messages.some(m => m.cursor === target())});
      }
    } catch (err) {
      if (!current()) return;
      if (!err.disconnected) {
        timer = setTimeout(() => {
          if (current()) load(mode, attempt + 1);
        }, retryDelay(attempt));
        return;
      }
    }
    loading(null);
  }

  return {reset, open:() => load('open'), older:() => load('older'), sync:() => load('sync')};
}
