const key = 'browser-notifications';
const settings = new EventTarget();
// undefined is a standalone installation. Hosted needs a confirmed Host first.
function preferenceKey(host) {
  return host === undefined ? key : host ? key + ':host:' + host : null;
}

export function notificationsEnabled(host) {
  const preference = preferenceKey(host);
  if (!preference) return false;
  try { return localStorage.getItem(preference) === 'true' && globalThis.Notification?.permission === 'granted'; }
  catch { return false; }
}
export async function setNotificationsEnabled(enabled, host) {
  const preference = preferenceKey(host);
  if (!preference) return '';
  const epochKey = preference + ':epoch';
  try {
    if (!enabled) {
      localStorage.removeItem(preference);
      localStorage.setItem(epochKey, crypto.randomUUID());
      return '';
    }
    if (!globalThis.Notification) return 'Уведомления недоступны в этом браузере';
    const before = localStorage.getItem(epochKey);
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') return permission === 'denied' ? 'Разрешите уведомления в настройках браузера' : '';
    if (before === localStorage.getItem(epochKey)) {
      localStorage.setItem(preference, 'true');
      settings.dispatchEvent(new CustomEvent('enabled', {detail:preference}));
    }
    return '';
  } catch { return 'Уведомления недоступны в этом браузере'; }
}
export function shouldNotify({enabled, permission, text, visibility, native}) {
  return enabled && permission === 'granted' && !!text?.trim() && visibility !== 'visible' && !native;
}

const valid = n => Number.isSafeInteger(n) && n >= 0;
const validReply = item => valid(item?.cursor) && item.cursor > 0 && typeof item.text === 'string';

function visibleReply(item, experimental) {
  if ((item.sessionId ?? 1) !== 1 || item.summaryPilot || item.liveTranscript || item.service || item.voice || item.callId != null || item.delegationIntro ||
      item.internalAnswer || item.report || item.reportId || typeof item.text !== 'string' ||
      !item.text.trim() || /^\s*(?:NO_REPLY|\[report #)/u.test(item.text)) return false;
  if (item.replySource !== undefined) return item.replySource === 'tool';
  return !experimental || item.confirmed === true;
}

// Give the visible chat time to render and broadcast replySeen.
const grace = 1200;

// Web Locks do not synchronize localStorage snapshots across Chromium processes.
// Read and write the cursor in the same serialized IndexedDB transaction.
function updateReplies(name, commit) {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(key + ':replies', 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore('hosts');
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      try {
        const tx = db.transaction('hosts', 'readwrite');
        let result;
        tx.onabort = () => reject(tx.error);
        tx.oncomplete = () => resolve(result);
        const store = tx.objectStore('hosts');
        const read = store.get(name);
        read.onsuccess = () => {
          try { result = commit(read.result, store); }
          catch (error) { reject(error); }
        };
      } catch (error) { reject(error); }
      finally { db.close(); }
    };
  });
}

export function createReplyNotifications({request, open, native, hosted = false, diagnostics, onSeen}) {
  let current, destroyed = false;
  const cards = new Map();
  const timers = new Map();
  let lastHost, pendingClick, saveBaseline;
  // Event cursors are unique within one Host database, including across threads.
  const unconfirmed = new Map();
  const scope = host => hosted ? host || null : undefined;
  const enabled = event => {
    if (event.detail !== preferenceKey(scope(lastHost))) return;
    try { saveBaseline?.(); } catch { /* Storage may be unavailable. */ }
  };
  settings.addEventListener('enabled', enabled);

  function waitForSeen() {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        resolve();
      }, grace);
      timers.set(timer, resolve);
    });
  }

  function closeCards() {
    for (const {card} of cards.values()) card.close();
    cards.clear();
  }

  function report(host, cursor, reason) {
    if (!host || current?.host !== host || !cursor || !current.diagnostics) return;
    request({type:'notificationDiagnostic', replyHost:host, cursor, id:1, device:'browser', reason}).catch(() => {});
  }

  function show(host, cursor, text) {
    if (!text.trim()) return;
    const tag = cursor ? `secretary-reply:${host}:${cursor}` : 'secretary-reply';
    const card = new Notification('Secretary', {body:text.slice(0,200), tag});
    cards.set(tag, {card, cursor});
    card.onshow = () => report(host, cursor, 'shown');
    card.onerror = () => {
      if (cards.get(tag)?.card === card) cards.delete(tag);
      report(host, cursor, 'failed');
    };
    card.onclose = () => {
      report(host, cursor, 'closed');
      if (cards.get(tag)?.card === card) cards.delete(tag);
    };
    card.onclick = () => {
      if (cards.get(tag)?.card !== card) return;
      cards.delete(tag);
      card.close();
      globalThis.window?.focus?.();
      if (destroyed || host !== lastHost) return;
      if (current) open(cursor);
      else pendingClick = {host, cursor};
    };
  }

  function disconnect() {
    // Resume an active subscription only. If disabled before disconnect, skip the offline backlog.
    if (current && !notificationsEnabled(scope(current.host))) saveBaseline = undefined;
    if (current) for (const timer of current.retries.values()) clearTimeout(timer);
    current = null;
    diagnostics?.(null);
    for (const [timer, resolve] of timers) {
      clearTimeout(timer);
      resolve();
    }
    timers.clear();
  }

  function connect(host, maximum, readSync, supported, experimental) {
    disconnect();
    const changedHost = host !== lastHost;
    if (changedHost) closeCards();
    lastHost = host;
    saveBaseline = undefined;
    const session = current = {host, readSync, experimental, diagnostics:supported, confirmed:new Set(), retries:new Map()};
    if (supported && host) diagnostics?.(async cursor => {
      if (current !== session || !valid(cursor) || !cursor) throw Error('Запрос устарел');
      const result = await request({type:'notificationDiagnostics', replyHost:host, cursor, id:1});
      if (current !== session) throw Error('Подключение изменилось');
      if (!Array.isArray(result.events)) throw Error('Нет данных диагностики');
      if (Number.isFinite(result.seenAt)) receive({type:'replySeen', sessionId:1, cursor, seenAt:result.seenAt});
      return result.events;
    });
    if (!readSync || !host || changedHost) unconfirmed.clear();
    else {
      const outstanding = [...unconfirmed.values()];
      queueMicrotask(() => {
        if (current !== session) return;
        for (const command of outstanding)
          if (unconfirmed.get(readKey(command)) === command) transmit(session, command);
      });
    }
    const click = pendingClick;
    pendingClick = null;
    if (click && click.host === host && (!host || click.cursor <= maximum)) open(click.cursor);
    if (native || (hosted && !host)) return;
    if (!host) {
      session.live = ({text}) => {
        if (typeof text === 'string' && shouldNotify({enabled:notificationsEnabled(),
          permission:globalThis.Notification?.permission, visibility:document.visibilityState, text, native})) {
          try { show(null, undefined, text); } catch {}
        }
      };
      return;
    }

    let latest = maximum;
    const preference = preferenceKey(scope(host));
    const name = hosted ? preference : key + ':' + host;

    function epoch() {
      try {
        if (notificationsEnabled(scope(host))) return localStorage.getItem(preference + ':epoch') ?? '';
        return null;
      } catch { return null; }
    }

    // Only the synchronous read/modify/write needs a lock. Never block seen on network or timers.
    // A clean page may have skipped unread standard replies. Only advance
    // the shared baseline after a full standard replay.
    function throughFor(state, clean) {
      return clean && valid(state.cleanThrough) ? Math.max(state.through, state.cleanThrough) : state.through;
    }
    function advance(state, cursor) {
      if (session.experimental) state.cleanThrough = Math.max(throughFor(state,true), cursor);
      else {
        state.through = Math.max(state.through, cursor);
        if (state.through >= state.cleanThrough) delete state.cleanThrough;
      }
    }

    async function update(version, change, {persistOnDisconnect = false} = {}) {
      if (version === null) return;
      return updateReplies(name, (state, store) => {
        if ((!persistOnDisconnect && current !== session) || epoch() !== version) return;
        // Migrate the previous cursor on first use only.
        if (!hosted && state === undefined) {
          try { state = JSON.parse(localStorage.getItem(name)); } catch { state = null; }
        }
        if (state?.version !== version || !Array.isArray(state.ids) || !state.ids.every(valid) ||
            !(state.through === null || valid(state.through))) {
          state = {version, through:null, ids:[]};
        }
        try {
          change(state);
        } finally {
          // A later Notification on the same page can fail after earlier cards were shown.
          state.ids = state.ids.filter(id => id > state.through).slice(-256);
          store.put(state, name);
        }
        return throughFor(state,session.experimental);
      });
    }

    session.read = cursor => {
      const tag = `secretary-reply:${host}:${cursor}`;
      cards.get(tag)?.card.close();
      cards.delete(tag);
      return update(epoch(), state => {
        if (!state.ids.includes(cursor)) state.ids.push(cursor);
      }).catch(() => {});
    };

    function process(state, item) {
      const cursor = item.cursor;
      if (!visibleReply(item,session.experimental)) return;
      if (Number.isFinite(item.seenAt) || session.confirmed.has(readKey(item)) || unconfirmed.has(readKey(item))) {
        report(host, cursor, 'suppressed');
      } else if (cursor <= throughFor(state,visibleReply(item,true)) || state.ids.includes(cursor)) {
        report(host, cursor, 'duplicate');
        return;
      } else {
        try { show(host, cursor, item.text); }
        catch (error) {
          report(host, cursor, 'failed');
          throw error;
        }
      }
      if (!state.ids.includes(cursor)) state.ids.push(cursor);
    }

    let revision = 0;
    async function replay(version) {
      const mode = revision;
      let ahead;
      let after = await update(version, state => {
        state.through ??= maximum;
        if (readSync) {
          ahead = new Set(state.ids.filter(id => id > maximum));
        } else {
          state.through = Math.min(state.through, maximum);
          if (valid(state.cleanThrough)) state.cleanThrough = Math.min(state.cleanThrough,maximum);
          state.ids = state.ids.filter(id => id <= maximum);
        }
      });
      // A late hello can trail another tab. Only rewind after a fresh server
      // snapshot and only if no tab advanced the shared cursor meanwhile.
      if (readSync && (after > maximum || ahead?.size) && current === session) {
        const snapshot = await request({type:'replyWatermark'});
        if (current !== session || mode !== revision || snapshot.replyHost !== host || !valid(snapshot.replyCursor)) return;
        maximum = snapshot.replyCursor;
        latest = Math.max(latest, maximum);
        after = await update(version, state => {
          if (throughFor(state,session.experimental) === after) {
            state.through = Math.min(state.through, maximum);
            if (valid(state.cleanThrough)) state.cleanThrough = Math.min(state.cleanThrough,maximum);
          }
          // Prune stale IDs independently of cursor advancement, preserving new marks.
          state.ids = state.ids.filter(id => id <= maximum || !ahead.has(id));
        });
      }
      if (current !== session || mode !== revision || !valid(after)) return;
      // Reconcile visible cards too: a replySeen broadcast can be missed while offline.
      const active = new Map(cards);
      for (const [tag, {card, cursor}] of active) {
        if (cursor > maximum) {
          cards.delete(tag);
          active.delete(tag);
          card.close();
        } else after = Math.min(after, cursor - 1);
      }
      if (after >= maximum) return;
      while (current === session && epoch() === version && valid(after)) {
        const {items:page, through, hasMore} = await request({type:'replies', after});
        if (!valid(through) || through <= after || typeof hasMore !== 'boolean' ||
            !Array.isArray(page) || !page.every(item => validReply(item) && item.cursor <= through)) return;
        if (current !== session || mode !== revision) return;
        const items = page.filter(item => visibleReply(item,session.experimental));
        for (const [tag, entry] of active) {
          if (entry.cursor > through) continue;
          active.delete(tag);
          if (cards.get(tag) === entry && !items.some(item => item.cursor === entry.cursor && !Number.isFinite(item.seenAt))) {
            cards.delete(tag);
            entry.card.close();
          }
        }
        if (items.length) await waitForSeen();
        await update(version, state => {
          if (mode !== revision) return;
          for (const item of items) process(state, item);
          advance(state,through);
        });
        if (!hasMore) break;
        after = through;
      }
    }

    // Keep the last confirmed Host and cursor available for enabling even while offline.
    saveBaseline = () => {
      const version = epoch();
      if (version === null) return;
      const baseline = latest;
      update(version, state => { state.through ??= baseline; }, {persistOnDisconnect:true}).catch(() => {});
    };
    const initial = epoch();
    let ready = replay(initial).catch(() => {});
    async function refreshMode() {
      const mode = ++revision;
      const version = epoch();
      if (version === null) return;
      const snapshot = await request({type:'replyWatermark'}).catch(() => null);
      if (current !== session || mode !== revision) return;
      maximum = latest = Math.max(latest, snapshot?.replyHost === host && valid(snapshot.replyCursor) ? snapshot.replyCursor : 0);
      await replay(version);
    }
    session.changeMode = () => { ready = refreshMode().catch(() => {}); };
    session.live = item => {
      if (!validReply(item)) return;
      const previous = latest;
      const mode = revision;
      latest = Math.max(latest, item.cursor);
      const version = epoch();
      if (version === null) return;
      waitForSeen().then(async () => {
        if (current !== session) return;
        if (version === initial || revision) await ready;
        await update(version, state => {
          process(state, item);
          // Only advance from a confirmed predecessor. A failed card or page
          // leaves a gap for replay, including when enabled after hello.
          if (mode === revision && throughFor(state,session.experimental) >= previous) advance(state,item.cursor);
        }).catch(() => {});
      });
    };
  }

  function receive(msg) {
    if (destroyed) return;
    if (msg.type === 'hello') {
      const host = typeof msg.replyHost === 'string' && valid(msg.replyCursor) ? msg.replyHost : null;
      connect(host, msg.replyCursor, msg.readSync === true, msg.notificationDiagnostics === 1, msg.experimentalMode === true);
    } else if (current && msg.type === 'experimentalMode') {
      if (current.experimental === (msg.enabled === true)) return;
      current.experimental = msg.enabled === true;
      current.changeMode?.();
    } else if (current && msg.type === 'secretary_reply' && visibleReply(msg,current.experimental)) current.live?.(msg);
    else if (current && msg.type === 'replySeen' && valid(msg.cursor)) {
      if (msg.replyHost && msg.replyHost !== current.host) return;
      const sessionId = msg.sessionId ?? msg.id ?? 1;
      if (!valid(sessionId) || !sessionId) return;
      confirm(current, {sessionId, cursor:msg.cursor});
      if (sessionId === 1) current.read?.(msg.cursor);
      if (Number.isFinite(msg.seenAt)) onSeen?.(sessionId, msg.cursor, msg.seenAt);
    }
  }

  function readKey({sessionId = 1, cursor}) {
    return `${sessionId}:${cursor}`;
  }

  function confirm(session, command) {
    const key = readKey(command);
    clearTimeout(session.retries.get(key));
    session.retries.delete(key);
    unconfirmed.delete(key);
    session.confirmed.add(key);
    if (session.confirmed.size > 512) session.confirmed.delete(session.confirmed.values().next().value);
  }

  async function transmit(session, command, delay = 1000) {
    try {
      const reply = await request(command);
      if (current !== session) return;
      confirm(session, command);
      if (Number.isFinite(reply?.seenAt)) onSeen?.(command.sessionId ?? 1, command.cursor, reply.seenAt);
    } catch (error) {
      const key = readKey(command);
      if (current !== session || unconfirmed.get(key) !== command || error?.disconnected) return;
      if (!error?.uncertain) return unconfirmed.delete(key);
      session.retries.set(key, setTimeout(() => {
        session.retries.delete(key);
        if (current === session && unconfirmed.get(key) === command)
          transmit(session, command, Math.min(30000, delay * 2));
      }, delay));
    }
  }

  async function seen(cursor, sessionId) {
    if (!current?.host || !valid(cursor) || !cursor) return;
    if (!current.readSync && sessionId != null && sessionId !== 1) return;
    const command = {type:'replySeen', cursor};
    if (current.readSync) {
      if (!valid(sessionId) || !sessionId) return;
      Object.assign(command, {sessionId, replyHost:current.host});
    }
    const key = readKey(command);
    if (current.confirmed.has(key) || unconfirmed.has(key)) return;
    if (current.readSync) unconfirmed.set(key, command);
    if ((command.sessionId ?? 1) === 1) current.read?.(cursor);
    await transmit(current, command);
  }

  function resetHost() {
    disconnect();
    lastHost = pendingClick = saveBaseline = undefined;
    unconfirmed.clear();
    closeCards();
  }

  function destroy() {
    settings.removeEventListener('enabled', enabled);
    destroyed = true;
    resetHost();
  }

  return {receive, seen, disconnect, resetHost, destroy};
}
