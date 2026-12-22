import { writable } from 'svelte/store';

export function createApps(request = fetch) {
  let active = false, revision = 0;
  const store = writable({ items: null, error: false }, () => {
    active = true;
    refresh();
    const timer = setInterval(refresh, 30000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      active = false;
      revision++;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  });

  async function refresh() {
    if (!active || document.hidden) return;
    const version = ++revision;
    try {
      const response = await request('/apps');
      if ([401, 403, 409].includes(response.status)) {
        if (version === revision) store.set({ items: [], error: true });
        return;
      }
      if (!response.ok) throw new Error();
      const items = await response.json();
      if (!Array.isArray(items)) throw new Error();
      if (version === revision) store.set({ items, error: false });
    } catch {
      if (version === revision) store.update(state => ({ ...state, error: true }));
    }
  }

  async function setPinned(id, pinned) {
    const response = await request(`/apps/${encodeURIComponent(id)}/${pinned ? 'pin' : 'unpin'}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    if (!response.ok && response.status !== 404) throw new Error();
    const app = response.ok ? await response.json() : null;
    revision++;
    store.update(state => ({
      ...state,
      items: app ? state.items.map(item => item.id === id ? app : item) : state.items.filter(item => item.id !== id),
    }));
    return app;
  }

  return { subscribe: store.subscribe, refresh, setPinned };
}
