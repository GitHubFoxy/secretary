<script>
  import { getContext } from 'svelte';
  const hostFetch = getContext('hostFetch');
  import Icon from './Icon.svelte';
  import { harnesses, modelLabel } from '../agents.js';
  let { valid = $bindable(true), remoteHarnesses = null, harness = $bindable(), model = $bindable(), reasoning = $bindable(), current = null } = $props();

  let details = $state([]);
  // Hosted может отключать harness через SECRETARY_HARNESSES: лишние показываем Disabled.
  let available = $state(harnesses.map(h => h.value));
  $effect(() => {
    if (remoteHarnesses) return;
    hostFetch('/harnesses').then(r => r.json()).then(
      result => { if (Array.isArray(result.harnesses) && result.harnesses.length) available = result.harnesses; },
      () => {},
    );
  });
  const isAvailable = h => (remoteHarnesses ?? available).includes(h.value);
  $effect(() => { valid = (remoteHarnesses ?? available).includes(harness) && !!model?.trim() && !loading; });
  // Сессия может хранить псевдоним Claude Code («opus»): он остаётся значением своей модели в списке.
  const matches = m => m.id === model || m.aliases?.includes(model);
  const missingRemoteModel = $derived(remoteHarnesses && details.length && model?.trim() && !details.some(matches));
  let levels = $derived(details.find(matches)?.supportedReasoningEfforts.map(e => e.reasoningEffort) ?? []);
  let loading = $state(false);
  let loadError = $state('');
  let requestId = 0;

  // Номер запроса отсекает ответы, которые пришли после смены агента.
  async function loadModels(name) {
    const id = ++requestId;
    loading = true;
    details = [];
    loadError = '';
    try {
      const response = await hostFetch(`/model-details?harness=${name}`);
      if (!response.ok) {
        if (id === requestId) loadError = `Не удалось получить список моделей с Host (HTTP ${response.status}).`;
        return;
      }
      const list = await response.json();
      if (id !== requestId) return;
      if (!list.length) {
        loadError = 'Host вернул пустой список моделей.';
        return;
      }
      details = list;
      if (!list.some(matches) && (!remoteHarnesses || !model?.trim())) model = list[0].id;
    } catch {
      if (id === requestId) loadError = 'Не удалось получить список моделей с Host. Проверьте соединение.';
    } finally {
      if (id === requestId) loading = false;
    }
  }

  $effect(() => { if (harness) loadModels(harness); });
  $effect(() => { if (details.length && reasoning && !levels.includes(reasoning)) reasoning = null; });
</script>

<div class="flex flex-col gap-3">
  <div role="group" aria-label="Агент" class="grid grid-cols-2 gap-2">
    {#each harnesses as item (item.value)}
      {@const on = harness === item.value}
      {@const off = !isAvailable(item)}
      <button
        type="button"
        aria-pressed={on}
        disabled={off}
        title={off ? 'Недоступно на этой машине' : undefined}
        class="rounded-2xl p-3 text-left transition-colors {on ? 'border-2 bg-neutral-800/50 ' + (item.value === 'claude' ? 'border-[#D97757]' : 'border-neutral-200') : 'border border-neutral-800 hover:bg-neutral-900'} {off ? 'cursor-not-allowed opacity-40 hover:bg-transparent' : 'cursor-pointer'}"
        onclick={() => { if (!off && !on) { harness = item.value; if (remoteHarnesses) { model = ''; reasoning = null; } } }}
      >
        <Icon name={item.value} class="mb-2 size-6 {item.accent}" />
        <span class="block text-sm font-medium text-neutral-100">{item.title}</span>
        <span class="block h-4 text-[11px] text-neutral-500">{off ? 'отключено' : current === item.value ? 'сейчас' : ''}</span>
      </button>
    {/each}
  </div>

  <div class="divide-y divide-neutral-800/80 rounded-xl border border-neutral-800 bg-neutral-900/50">
    <div class="flex items-center justify-between gap-2 px-3.5 py-2">
      <label for="picker-model" class="shrink-0 text-xs text-neutral-400">Модель</label>
      <div class="flex min-w-0 flex-1 items-center justify-end gap-1">
        {#if remoteHarnesses && loadError}
          <input id="picker-model" class="field min-w-0" placeholder="ID модели" bind:value={model} />
        {:else}
        <select
          id="picker-model"
          class="min-w-0 max-w-full cursor-pointer truncate bg-transparent py-1 text-right text-sm text-neutral-100 focus:outline-none disabled:opacity-40"
          bind:value={model}
          disabled={!details.length}
        >
          {#if missingRemoteModel}<option value={model}>{model}</option>{/if}
          {#each details as m (m.id)}<option class="bg-neutral-900 text-neutral-100" value={matches(m) ? model : m.id}>{modelLabel(m.id)}</option>{/each}
        </select>
        {/if}
        <button
          type="button"
          class="grid size-7 shrink-0 cursor-pointer place-items-center rounded-md text-neutral-500 transition-colors hover:bg-neutral-800 hover:text-neutral-200 disabled:opacity-40"
          title="Обновить список моделей"
          aria-label="Обновить список моделей"
          disabled={loading}
          onclick={() => loadModels(harness)}
        >
          <Icon name="refresh" class="size-3.5 {loading ? 'animate-spin' : ''}" />
        </button>
      </div>
    </div>
    <div class="flex items-center justify-between gap-2 px-3.5 py-2">
      <label for="picker-reasoning" class="shrink-0 text-xs text-neutral-400">Reasoning</label>
      <select
        id="picker-reasoning"
        class="min-w-0 cursor-pointer bg-transparent py-1 text-right text-sm text-neutral-100 focus:outline-none disabled:opacity-40"
        bind:value={reasoning}
        disabled={loading || !!loadError}
      >
        <option class="bg-neutral-900 text-neutral-100" value={null}>По умолчанию</option>
        {#each levels as level (level)}<option class="bg-neutral-900 text-neutral-100" value={level}>{level}</option>{/each}
      </select>
    </div>
  </div>

  {#if loading}
    <p role="status" class="text-xs text-neutral-400">Загружаем список моделей с Host…</p>
  {:else if missingRemoteModel}
    <p role="status" class="break-words text-sm text-amber-300">Модели «{model}» нет в каталоге Host. Проверьте её доступность на выбранной машине или выберите другую модель.</p>
  {:else if loadError}
    <div role="alert" class="space-y-2 break-words text-sm text-amber-300">
      <p>{loadError}</p>
      {#if remoteHarnesses}
        <p>Введите ID модели, доступной на выбранной машине, или запросите список ещё раз.</p>
      {/if}
      <button type="button" class="btn-ghost w-full" onclick={() => loadModels(harness)}>Повторить загрузку списка моделей</button>
    </div>
  {/if}
</div>
