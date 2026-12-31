// Only opaque identifiers survive document teardown. A restored check can read
// a receipt, never reconstruct a command or grant permission to dispatch it.
export function receiptChecks({scope, lookup, confirm, retry, failed, onRestored, delays=[1500,4000,10000,30000]}) {
  const checks = new Map();
  let restored;
  function publishRestored() {
    onRestored?.([...checks.values()].filter(entry => entry.restored && current(entry))
      .map(({session,id,stopped}) => ({session,id,stopped:!!stopped})));
  }
  function dismissRestored(session,id) {
    const entry = checks.get(id);
    if (entry?.restored && entry.session === session && current(entry)) forget(id);
  }
  function storageKey(owner, id) { return 'delivery-check:' + owner + ':' + id; }
  function forget(id) {
    const entry = checks.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    checks.delete(id);
    if (entry.restored) publishRestored();
    try { localStorage.removeItem(storageKey(entry.owner,id)); } catch {}
  }
  function track(session, id) {
    const owner = scope();
    if (!owner) return;
    const existing = checks.get(id);
    if (existing && existing.owner!==owner) return;
    if (existing && !existing.stopped) {
      existing.probes=0;
      schedule(existing);
      return;
    }
    // A user-initiated retry after exhaustion gets its own check budget.
    const entry = {session,id,owner,attempt:0,probes:0};
    checks.set(id,entry);
    schedule(entry);
    try { localStorage.setItem(storageKey(owner,id), JSON.stringify([session,Date.now()])); } catch {}
  }
  function current(entry) {
    return checks.get(entry.id) === entry && scope() === entry.owner;
  }
  function schedule(entry) {
    if (!current(entry) || entry.timer != null || entry.stopped) return;
    // While the send RPC is still pending, probe only. Its timeout starts
    // a separate retry budget and only a definitive miss can authorize replay.
    if (entry.probes != null) {
      if (entry.probes >= delays.length) return;
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        check(entry);
      }, delays[entry.probes++]);
      return;
    }
    if (entry.attempt >= delays.length) {
      entry.stopped = true;
      if (entry.restored) publishRestored();
      else failed(entry.id);
      return;
    }
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      entry.attempt++;
      check(entry,true);
    }, delays[entry.attempt]);
  }
  async function check(entry, automatic=false) {
    if (!current(entry) || entry.checking) return;
    entry.checking = true;
    let received;
    try { received = await lookup(entry.session,entry.id); }
    catch { /* No authoritative answer. Check again without sending. */ }
    entry.checking = false;
    if (!current(entry)) return;
    if (received === true) {
      forget(entry.id);
      confirm(entry.session,entry.id);
      return;
    }
    if (automatic && received === false && !entry.restored && !entry.stopped && entry.attempt<=2 && retry(entry.id)) return;
    schedule(entry);
  }
  function delayed(id) {
    const entry=checks.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.timer=undefined;
    delete entry.probes;
    if (entry.attempt) schedule(entry);
    else check(entry);
  }
  function wake() {
    const owner=scope();
    if (owner!==restored) {
      // Detach old reads without deleting another scope's recovery records.
      for (const [id,entry] of checks) {
        if (!entry.restored) continue;
        clearTimeout(entry.timer);
        checks.delete(id);
      }
      if (!owner) {
        restored=undefined;
        publishRestored();
        return;
      }
      restored=owner;
      const prefix=storageKey(owner,'');
      try {
        for (const key of Object.keys(localStorage)) {
          if (!key.startsWith(prefix)) continue;
          const id=key.slice(prefix.length);
          if (!id || id.includes(':') || checks.has(id)) continue;
          let session,time;
          try { [session,time]=JSON.parse(localStorage.getItem(key)); }
          catch { continue; }
          if (!Number.isSafeInteger(session) || !(time>Date.now()-86400000)) { localStorage.removeItem(key); continue; }
          checks.set(id,{session,id,owner,attempt:0,restored:true});
        }
      } catch {}
      publishRestored();
    }
    for (const entry of checks.values()) check(entry);
  }
  return {track,forget,delayed,wake,dismissRestored,has:id=>checks.has(id)};
}
