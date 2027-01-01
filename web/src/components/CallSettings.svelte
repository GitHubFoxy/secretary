<script>
  import { untrack } from 'svelte';
  import VoiceAccount from './VoiceAccount.svelte';
  import CallModel from './CallModel.svelte';
  import Icon from './Icon.svelte';
  import { nativeOnly, providers, savedRoute, saveRoute, supportsRoute } from '../call-route.js';
  import { callCatalog } from '../call-catalog.svelte.js';

  let {routeHost, realtime, callActive, connected = true} = $props();
  let selected = $state('');
  $effect(() => {
    routeHost;
    connected;
    selected = '';
  });
  let changing = $state(false);
  let revision = $state(0);
  const catalog = callCatalog(() => {
    revision;
    routeHost;
    return connected && realtime;
  });
  let route = $state.raw(untrack(() => savedRoute(routeHost)));
  let storageError = $state(false);

  // The call can change the stored model while the profile remains mounted.
  $effect(() => {
    if (!callActive) route = savedRoute(routeHost);
  });

  function choose(next) {
    if (changing || callActive || !supportsRoute(catalog(), next.id, next.voice)) return;
    storageError = !saveRoute(next, routeHost);
    if (!storageError) route = next;
  }
</script>

{#if callActive}
  <p role="status" class="text-sm text-neutral-100">{#if !nativeOnly}Модель и голос можно выбрать на экране звонка. {/if}Подключение можно изменить после звонка.</p>
{/if}
<div class="grid min-w-0 grid-cols-1 items-start gap-2 md:grid-cols-2 md:gap-4">
  <div class="min-w-0">
    <CallModel {connected} locked={callActive || changing} {realtime} catalog={catalog()} {route} onchoose={choose} />
    {#if storageError}
      <p role="alert" class="text-sm text-neutral-200">Не удалось сохранить режим и голос на этом устройстве.</p>
    {/if}
  </div>
  {#if connected && realtime?.voiceAccount}
    <section class="divide-y divide-neutral-800 rounded-2xl border border-neutral-800 bg-neutral-900/50 text-sm text-neutral-200">
      {#each Object.entries(providers) as [provider,title]}
        {#if provider === 'vercel' || provider === 'pag'}
          {@const available = provider === 'vercel'
            ? catalog().direct.some(model => model.provider === 'vercel')
            : catalog().cascade.llm.some(model => model.id.startsWith('voice-pag/'))}
          {#if available}
            <div class="flex flex-wrap justify-between gap-1 px-3 py-3">
              <span>{title} · через Host</span>
              <span class="text-xs text-neutral-400">{provider === 'pag' ? 'Запросы и ответы сохраняются' : 'Звонки платные'}</span>
            </div>
          {/if}
        {:else if provider === 'host'}
          <div class="flex items-center justify-between gap-2 px-3 py-2">
            <span>Host</span>
            <button class="icon-btn" aria-label="Обновить модели Host" disabled={changing || callActive} onclick={() => revision++}><Icon name="refresh" class="size-4" /></button>
          </div>
        {:else}
          <div>
            <button class="flex min-h-11 w-full items-center justify-between gap-2 px-3 text-left disabled:opacity-50" aria-expanded={selected === provider}
              disabled={changing || callActive} onclick={() => selected = selected === provider ? '' : provider}>
              {title}
              <Icon name="chevron" class={`size-4 text-neutral-400 ${selected === provider ? 'rotate-180' : ''}`} />
            </button>
            {#if selected === provider}
              <VoiceAccount {provider} {realtime} {callActive} bind:changing onreload={() => revision++} />
            {/if}
          </div>
        {/if}
      {/each}
      <div class="flex flex-wrap justify-between gap-1 px-3 py-3 text-neutral-500">
        Secretary Inference <span class="text-xs">Недоступен</span>
      </div>
    </section>
  {/if}
</div>
