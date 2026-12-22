<script>
  import CallModel from './CallModel.svelte';
  import { savedRoute, saveRoute, directModels, supportsVoice } from '../call-route.js';

  let {session, realtime, onchangeModel, callActive, connected = true} = $props();
  let route = $state(savedRoute());
  let catalog = $state([]), checked = $state(false), catalogError = $state(false);
  let storageError = $state(false);

  $effect(() => {
    const api = realtime;
    let stale = false;
    catalog = [];
    checked = catalogError = false;
    if (!connected) return;
    async function refresh() {
      try {
        const list = directModels(await api.models());
        if (!stale) catalog = list;
      } catch {
        if (!stale) catalogError = true;
      } finally {
        if (!stale) checked = true;
      }
    }
    refresh();
    return () => { stale = true; };
  });

  function choose(id, voice) {
    if (callActive || (id && !supportsVoice(catalog, id, voice))) return;
    storageError = !saveRoute(id, voice);
    if (!storageError) route = {id, voice};
  }
</script>

{#if callActive}
  <p role="status" class="text-sm text-neutral-100">Идёт звонок. Изменить настройки можно после его завершения.</p>
{/if}
<CallModel {session} {connected} readOnly={callActive} busy={session.status === 'running'}
  {onchangeModel} {catalog} {checked} {catalogError} model={route.id} voice={route.voice} onchoose={choose} />
{#if storageError}
  <p role="alert" class="text-sm text-neutral-200">Не удалось сохранить режим и голос на этом устройстве.</p>
{/if}
