import { onMount } from 'svelte';

export function skillCatalog(request, unavailable, fallback = unavailable) {
  const state = $state({catalog:null, busy:false, error:''});
  let disposed = false;

  onMount(() => {
    load();
    return () => { disposed = true; };
  });

  async function load(command) {
    if (state.busy || disposed) return;
    state.busy = true;
    state.error = '';
    try {
      const result = await request(command);
      if (disposed) return;
      if (!Array.isArray(result.items) || typeof result.scope !== 'string' || !Number.isInteger(result.epoch))
        throw Error(unavailable);
      state.catalog = result;
    } catch (e) {
      if (disposed) return;
      state.catalog = null;
      state.error = e.message || fallback;
    } finally {
      if (!disposed) state.busy = false;
    }
  }

  return {state, load, get disposed() { return disposed; }};
}
