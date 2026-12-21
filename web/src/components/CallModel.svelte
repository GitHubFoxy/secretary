<script module>
  const catalogs = new Map();
  function models(harness) {
    if (!catalogs.has(harness)) {
      const request = fetch(`/model-details?harness=${encodeURIComponent(harness)}`, {signal:AbortSignal.timeout(15000)})
        .then(async response => {
          if (!response.ok) throw new Error();
          const list = await response.json();
          if (!Array.isArray(list) || !list.length) throw new Error();
          return list;
        })
        .catch(error => { catalogs.delete(harness); throw error; });
      catalogs.set(harness, request);
    }
    return catalogs.get(harness);
  }
</script>

<script>
  import CallVoice from './CallVoice.svelte';
  import { modelLabel } from '../agents.js';
  let {session, connected, busy, onasr, onchangeModel} = $props();
  let open = $state(false), saving = $state(false), notice = $state('');
  const current = model => model.id === session.model || !!model.aliases?.includes(session.model);

  async function choose(model) {
    if (busy || saving || !connected || current(model)) return;
    saving = true;
    notice = '';
    try {
      await onchangeModel(model);
      notice = 'Модель изменена';
    } catch {
      catalogs.delete(session.harness);
      notice = 'Смена модели не подтверждена. Проверьте текущую модель.';
    } finally {
      saving = open = false;
    }
  }
</script>

<div class="relative mx-auto w-full max-w-sm divide-y divide-white/10 rounded-2xl bg-white/10 text-sm">
  <button class="flex min-h-11 w-full items-center gap-2 px-3 disabled:opacity-60"
    disabled={!connected || saving} aria-expanded={open} aria-label="Модель звонка, {session.model}"
    onclick={() => { open = !open; notice = ''; }}>
    <span class="mr-auto shrink-0 text-neutral-300">Модель</span><span class="truncate">{session.model?.includes('/') ? session.model.split('/').at(-1) : modelLabel(session.model)}</span><span aria-hidden="true">{open ? '▴' : '▾'}</span>
  </button>
  {#if open}
    <div class="absolute inset-x-0 bottom-full z-10 mb-1 max-h-[25dvh] overflow-y-auto rounded-2xl border border-white/10 bg-neutral-800 p-2">
      {#await models(session.harness)}
        <p role="status">Загружаю модели…</p>
      {:then list}
        {#if list.length === 1 && current(list[0])}
          <p>Доступна одна модель</p>
        {:else}
          {#if busy}<p role="status">Сменить модель можно после ответа</p>{/if}
          {#each list as model}
            <button class="block min-h-11 w-full rounded-xl px-2 wrap-anywhere enabled:hover:bg-white/10 disabled:opacity-60"
              aria-pressed={current(model)} disabled={!connected || saving || busy || current(model)}
              onclick={() => choose(model)}>{current(model) ? '✓ ' : ''}{model.id}</button>
          {/each}
        {/if}
      {:catch}
        <p role="alert">Модели недоступны. Откройте список ещё раз.</p>
      {/await}
    </div>
  {/if}
  <CallVoice {onasr} {connected} />
  <p role="status" class="text-teal-200">{saving ? 'Меняю модель…' : notice}</p>
</div>
