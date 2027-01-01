export function createDrafts({request, selected, setText, onError, onBusy, inDelivery = () => false}) {
  const from = crypto.randomUUID();
  const pending = new Map(), revisions = new Map();
  let token = 0, visible, saved, deferred, versioned = false;

  function clear(id) {
    clearTimeout(pending.get(id)?.timer);
    pending.delete(id);
    if (!pending.size) onBusy?.(false);
  }

  function observe(id, state) {
    if (state?.revision === undefined) return !versioned;
    if (state.revision < (revisions.get(id) ?? 0)) return false;
    revisions.set(id, state.revision);
    return true;
  }

  function save(id) {
    const entry = pending.get(id);
    if (!entry || entry.saving) return;
    clearTimeout(entry.timer);
    entry.saving = true;
    // Once a different write may have reached Host, undo is a new edit even if its ACK is lost.
    const previous = selected() === id ? saved : undefined;
    if (previous && previous.draftId !== entry.draftId) saved = undefined;
    const retryRevision = entry.retryRevision;
    const base = revisions.get(id) ?? 0;
    const previousDraft = entry.previousDraft;
    request({type:'draftSave', id, text:entry.text, from, draftId:entry.draftId, retryRevision, previousDraft}).then(result => {
      if (result?.localOnly && pending.get(id) === entry) {
        if (entry.sent) clear(id);
        else {
          entry.saving = false;
          if (selected() === id) saved = previous;
        }
        return;
      }
      const current = observe(id, result);
      if (pending.get(id) !== entry) return;
      clear(id);
      if (current && result?.draftId && selected() === id && !entry.sent) {
        saved = result;
        visible = result.draftId;
        if (result.unchanged) setText(result.text);
      }
    }, err => {
      entry.saving = false;
      // An offline edit that never reached the socket is a fresh write, not a replay.
      if (err.dispatched) entry.retryRevision ??= base;
      else if (err.disconnected && pending.get(id) === entry && selected() === id && !entry.sent) saved = previous;
      if (!err.disconnected && pending.get(id) === entry && selected() === id && !entry.sent) onError(`Не удалось сохранить черновик: ${err.message}`);
    });
  }
  function schedule(text) {
    deferred = undefined;
    const id = selected();
    if (id === null) return;
    clearTimeout(pending.get(id)?.timer);
    // Edits undone before debounce still refer to the displayed version.
    const same = saved?.text === text;
    const entry = same ? {text, draftId:saved.draftId, retryRevision:saved.revision} : {text, draftId:crypto.randomUUID()};
    if (saved) entry.previousDraft = {draftId:saved.draftId,revision:saved.revision};
    visible = entry.draftId;
    pending.set(id, entry);
    onBusy?.(true);
    entry.timer = setTimeout(() => save(id), 500);
    token++;
  }
  async function load(id) {
    const current = ++token;
    try {
      const result = await request({type:'draft', id});
      if (selected() !== id || current !== token || !observe(id, result)) return;
      if (result.draftId && inDelivery(id, result.draftId)) return;
      saved = result.draftId ? result : undefined;
      visible = result.draftId;
      setText(result.text);
    } catch (err) { if (!err.disconnected && selected() === id && current === token) onError(err.message); }
  }
  function apply(msg) {
    deferred = undefined;
    token++;
    saved = msg.draftId ? msg : undefined;
    visible = msg.draftId;
    setText(msg.text);
  }
  return {
    blur() {
      if (deferred && deferred.sessionId === selected()) apply(deferred);
    },
    get busy() { return pending.size > 0; },
    get generation() { return token; },
    schedule,
    save,
    take(id) {
      deferred = undefined;
      // Flush the actual draft before dispatch. Only Host acceptance may delete it.
      token++;
      const draftId = visible;
      saved = visible = undefined;
      if (versioned) {
        const entry = pending.get(id);
        if (entry) entry.sent = true;
        save(id);
        return draftId;
      }
      schedule('');
      save(id);
    },
    select(id) {
      deferred = undefined;
      saved = undefined;
      const entry = pending.get(id);
      visible = entry?.sent ? undefined : entry?.draftId;
      if (entry) { token++; setText(entry.sent ? '' : entry.text); }
      else load(id);
    },
    reconnect(versions = false) {
      deferred = undefined;
      versioned = versions;
      for (const id of pending.keys()) save(id);
      const id = selected();
      if (id !== null && !pending.has(id)) load(id);
    },
    receive(msg, editing) {
      const id = msg.sessionId;
      if (msg.type !== 'draftChanged' || !observe(id, msg) || msg.from === from) return;
      const entry = pending.get(id);
      if (entry && msg.accepted !== entry.draftId) return;
      if (entry) clear(id);
      if (id !== selected()) return;
      if (msg.accepted && visible !== msg.accepted && deferred?.draftId !== msg.accepted) return;
      if (editing && !msg.accepted) {
        deferred = msg;
        return;
      }
      apply(msg);
    },
  };
}
