import { nativeOnly, directModels, cascadeModels } from './call-route.js';

export function callCatalog(connection) {
  const empty = () => ({direct:[], cascade:{asr:[], llm:[], tts:[]}});
  let catalog = $state(empty());
  $effect(() => {
    const api = connection();
    catalog = empty();
    if (!api) return;
    let stale = false;
    async function load(kind, fetchModels) {
      try {
        const models = await fetchModels();
        if (!stale) catalog[kind] = models;
      } catch {
        if (!stale) catalog[kind + 'Error'] = true;
      } finally {
        if (!stale) catalog[kind + 'Ready'] = true;
      }
    }
    load('direct', async () => directModels(await api.models()));
    if (!nativeOnly) load('cascade', async () => cascadeModels(await api.catalog()));
    return () => { stale = true; };
  });
  return () => catalog;
}
