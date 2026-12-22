<script>
  import { untrack } from 'svelte';
  import CallModel from './CallModel.svelte';
  import { savedRoute, saveRoute, supportsRoute } from '../call-route.js';
  import { callCatalog } from '../call-catalog.svelte.js';

  let {routeHost, realtime, callActive, connected = true} = $props();
  const catalog = callCatalog(() => connected && realtime);
  let route = $state.raw(untrack(() => savedRoute(routeHost)));
  let storageError = $state(false);

  // The call can change the stored model while the profile remains mounted.
  $effect(() => {
    if (!callActive) route = savedRoute(routeHost);
  });

  function choose(next) {
    if (callActive || !supportsRoute(catalog(), next.id, next.voice)) return;
    storageError = !saveRoute(next, routeHost);
    if (!storageError) route = next;
  }
</script>

{#if callActive}
  <p role="status" class="text-sm text-neutral-100">Идёт звонок. Модель можно сменить в окне звонка между фразами.</p>
{/if}
<CallModel {connected} locked={callActive} {realtime} catalog={catalog()} {route} onchoose={choose} />
{#if storageError}
  <p role="alert" class="text-sm text-neutral-200">Не удалось сохранить режим и голос на этом устройстве.</p>
{/if}
