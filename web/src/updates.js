const handoff = 'secretary-update';
const lastAttempt = 'secretary-update-attempt';

// A fetch of index.html alone cannot guarantee that the next document will boot.
// Only navigate once the controlling worker has committed the complete build.
export function prepareUpdate(version) {
  const worker = navigator.serviceWorker?.controller;
  if (!worker) return false;
  const hosted = new URL(worker.scriptURL).search === '?hosted';
  return new Promise(resolve => {
    const {port1, port2} = new MessageChannel();
    const timeout = setTimeout(() => finish(false), 30000);
    function finish(ready) {
      clearTimeout(timeout);
      port1.close();
      resolve(ready && worker === navigator.serviceWorker.controller);
    }
    // Older hosted workers acknowledge the download but still navigate over the network.
    port1.onmessage = ({data}) => finish(data?.ready === true && data.version === version &&
      (!hosted || data.hosted === true));
    try { worker.postMessage({type:'prepareUpdate', version}, [port2]); }
    catch { finish(false); }
  });
}

export function takeUpdate(version, url, getStorage) {
  try {
    const storage = getStorage();
    const raw = storage.getItem(handoff);
    storage.removeItem(handoff);
    const saved = JSON.parse(raw);
    if (saved && url.searchParams.get('update') === version && saved.version === version &&
        Date.now() - saved.time < 60000) return saved.state;
  } catch { /* The normal chat loader works without session storage. */ }
}

export function createUpdateChecker({currentVersion, fetchVersion, isBusy, prepare, snapshot, replace, storage}) {
  let checking = false, stopped = false;
  return {
    async check() {
      if (checking || stopped) return;
      checking = true;
      try {
        const version = await fetchVersion();
        if (stopped || typeof version !== 'string' || !version || version === currentVersion || isBusy()) return;
        const store = storage();
        const previous = JSON.parse(store.getItem(lastAttempt));
        // A stale document or alternating deployments must not bounce the tab.
        if (previous && ((previous.from === currentVersion && previous.version === version) || Date.now() - previous.time < 30000)) return;
        if (!await prepare(version) || stopped || isBusy()) return;
        const time = Date.now();
        store.setItem(handoff, JSON.stringify({version, time, state:snapshot()}));
        try {
          store.setItem(lastAttempt, JSON.stringify({from:currentVersion, version, time}));
          replace(version);
        } catch {
          store.removeItem(handoff);
          return;
        }
        stopped = true;
      } catch { /* Offline, incomplete build or storage full: keep this document. */ }
      finally { checking = false; }
    },
    stop() { stopped = true; },
  };
}

// Keep both DOM input and native Share delivery locked until commit or cancellation.
export function switchDocument(win, url, lock) {
  // The Gateway adds this flag on entry. Login navigations bypass the worker.
  if (url.pathname === '/hosted/chat') url.searchParams.delete('login');
  lock(true);
  try {
    if (win.navigation?.navigate) {
      win.navigation.navigate(url.href, {history:'replace'}).committed.catch(() => lock(false));
      return;
    }
    win.location.replace(url.href);
    // Older WebViews don't expose navigation cancellation. Stop a stalled
    // navigation before allowing any changes to the snapshotted document.
    const timer = win.setTimeout(() => {
      win.stop();
      lock(false);
    }, 15000);
    win.addEventListener('pagehide', () => win.clearTimeout(timer), {once:true});
  } catch (error) {
    lock(false);
    throw error;
  }
}
