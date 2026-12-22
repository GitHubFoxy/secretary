<script>
  import CallModel from './CallModel.svelte';
  import { savedRoute, saveRoute, supportsRoute } from '../call-route.js';
  import { callCatalog } from '../call-catalog.svelte.js';

  let {realtime, callActive, connected = true} = $props();
  const catalog = callCatalog(() => connected && realtime);
  let route = $state(savedRoute());
  let storageError = $state(false);

  // The call can change the stored model while the profile remains mounted.
  $effect(() => {
    if (!callActive) route = savedRoute();
  });

  function choose(id, voice) {
    if (callActive || !supportsRoute(catalog(), id, voice)) return;
    storageError = !saveRoute(id, voice);
    if (!storageError) route = {id, voice};
  }
</script>

{#if callActive}
  <p role="status" class="text-sm text-neutral-100">Идёт звонок. Модель можно сменить в окне звонка между фразами.</p>
{/if}
<CallModel {connected} locked={callActive} {realtime} catalog={catalog()} model={route.id} voice={route.voice} onchoose={choose} />
{#if storageError}
  <p role="alert" class="text-sm text-neutral-200">Не удалось сохранить режим и голос на этом устройстве.</p>
{/if}
