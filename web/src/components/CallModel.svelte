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
  import { modelLabel } from '../agents.js';
  let {session, connected, busy, onchangeModel} = $props();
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

<div class="mx-auto max-w-sm text-sm">
  <button class="inline-flex min-h-11 max-w-full items-center gap-2 rounded-full bg-white/10 px-4 disabled:opacity-60"
    disabled={!connected || saving} aria-expanded={open} aria-label="Модель звонка, {session.model}"
    onclick={() => { open = !open; notice = ''; }}>
    <span class="truncate">{modelLabel(session.model)}</span><span aria-hidden="true">{open ? '▴' : '▾'}</span>
  </button>
  {#if open}
    <div class="mt-2 max-h-[28dvh] overflow-y-auto rounded-2xl border border-white/10 bg-black/30 p-2">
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
  <p role="status" class="text-teal-200">{saving ? 'Меняю модель…' : notice}</p>
</div>
