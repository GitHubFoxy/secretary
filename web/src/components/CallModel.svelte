<script module>
  import { nativeOnly } from '../call-route.js';
  import { ordered, hasRateLimit } from './call-order.js';
  const catalogs = new Map();
  function models(harness) {
    if (!catalogs.has(harness)) {
      const request = fetch(`/model-details?harness=${encodeURIComponent(harness)}`, {signal:AbortSignal.timeout(15000)})
        .then(async response => {
          if (!response.ok) throw new Error();
          const list = await response.json();
          if (!Array.isArray(list) || !list.length) throw new Error();
          return ordered('llm', list);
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
  let {session, connected, readOnly = false, catalogError = false, busy, onasr, onchangeModel, catalog = [], checked = false, model = '', voice = '', onchoose, routeBusy = false} = $props();
  let open = $state(false), voiceSaving = $state(false), saving = $state(false), notice = $state('');
  const selected = $derived(catalog.find(item => item.id === model));
  const editable = $derived(connected && !readOnly);
  const locked = $derived(!editable || routeBusy || saving || voiceSaving || !onchoose);
  const title = $derived(model ? selected?.name ?? 'Модель недоступна' : session.model?.includes('/') ? session.model.split('/').at(-1) : modelLabel(session.model));
  const current = item => item.id === session.model || !!item.aliases?.includes(session.model);

  function selectDirect(select, changeModel) {
    const next = select.value;
    select.value = changeModel ? model : voice;
    if (locked) return;
    if (!changeModel) return onchoose(model, next);
    const item = catalog.find(m => m.id === next);
    if (item) onchoose(item.id, item.voices[0]);
  }

  async function choose(item, select, previous) {
    select.value = previous;
    if (!item || busy || saving || !editable || current(item)) return;
    saving = true;
    notice = '';
    try {
      await onchangeModel(item);
    } catch {
      catalogs.delete(session.harness);
      notice = 'Смена модели не подтверждена. Проверьте текущую модель.';
    } finally {
      saving = false;
    }
  }
</script>

<div class="selector mx-auto w-full max-w-md rounded-2xl border border-white/10 bg-neutral-900 text-left text-sm [color-scheme:dark]">
  <button class="flex min-h-12 w-full items-center gap-2 px-3" aria-expanded={open}
    onclick={() => { open = !open; notice = ''; }}>
    <span class="shrink-0 rounded-lg bg-white/10 px-2 py-1 text-xs font-medium text-neutral-100">{model ? 'Прямой голос' : 'Каскад'}</span>
    <span class="flex-1 truncate">{title}</span>
    <svg aria-hidden="true" class="size-4 text-neutral-300" class:rotate-180={open} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="m3 6 5 5 5-5"/></svg>
  </button>
  {#if open}
    <div class="border-t border-white/10 p-3 pb-0">
      {#if catalogError}
        <p role="alert" class="mb-2 text-xs text-neutral-200">Не удалось загрузить модели прямого голоса. Откройте профиль ещё раз.</p>
      {:else if connected && !catalog.length}
        <p role="status" class="mb-2 text-xs text-neutral-200">{checked ? 'На этом сервере нет доступных моделей с прямым голосом.' : 'Проверяю доступность прямого голоса…'}</p>
      {/if}
      <div class="grid grid-cols-2 gap-1 text-xs">
        <span class="rounded-lg bg-white/10 p-2 text-neutral-100">✓ Ручной</span>
        {#each ['Баланс', 'Максимум качества', 'Минимум задержки'] as profile}
          <button disabled class="rounded-lg bg-white/5 px-1 py-2 text-neutral-400">{profile}</button>
        {/each}
      </div>
      <p class="my-2 text-xs text-neutral-400">Автопрофили недоступны. Устойчивость звонков и запас квот не подтверждены.</p>
      <div class="grid grid-cols-2 rounded-xl bg-black/40 p-1">
        <button aria-pressed={!model} disabled={nativeOnly || locked || !model} onclick={() => onchoose('', '')}>Каскад</button>
        <button aria-pressed={!!model} disabled={locked || !!model || !catalog.length}
          onclick={() => onchoose(catalog[0].id, catalog[0].voices[0])}>Прямой голос</button>
      </div>
      {#if !connected}<p role="status">Нет подключения</p>
      {:else if routeBusy}<p role="status">Сейчас нельзя сменить режим и голос.</p>{/if}
      {#if model}
        <p class="py-2 text-xs text-neutral-300">
          {#if model === 'openai/gpt-live-1' || model === 'gpt-live-1'}
            GPT-Live может предложить поручение для Secretary. Вы подтверждаете каждое действие. Secretary передаёт в GPT-Live данные подтверждённого запроса и его статус. Отчёты приходят без звука. Чтобы обсудить результат, спросите о нём GPT-Live.
          {:else}
            Прямой голос поддерживает разговор без доступа к файлам и поручениям Secretary.
          {/if}
        </p>
        <label>Модель
          <select disabled={locked || !catalog.length} value={model}
            onchange={e => selectDirect(e.currentTarget, true)}>
            {#if !selected}<option disabled value={model}>Недоступна</option>{/if}
            {#each catalog as item}<option value={item.id}>{item.name}</option>{/each}
          </select>
        </label>
        {#if selected}
          <label>Голос
            <select disabled={locked} value={voice} onchange={e => selectDirect(e.currentTarget, false)}>
              {#if !selected.voices.includes(voice)}<option disabled value={voice}>Недоступен</option>{/if}
              {#each selected.voices as name}<option value={name}>{name}</option>{/each}
            </select>
          </label>
        {/if}
      {/if}
    </div>
  {/if}
  <CallVoice direct={!!model} bind:saving={voiceSaving} {onasr} connected={editable} {routeBusy} visible={open && !model}>
    {#await models(session.harness)}
      <p role="status">Загружаю модели…</p>
    {:then list}
      {@const active = list.find(current)}
      <label>Модель
        <select disabled={!editable || saving || voiceSaving || busy} value={active?.id ?? ''}
          onchange={e => choose(list.find(m => m.id === e.currentTarget.value), e.currentTarget, active?.id ?? '')}>
          {#if !active}<option disabled value="">Недоступна</option>{/if}
          {#each list as item}
            <option value={item.id}>{item.id}{hasRateLimit(item.id) ? ' · 429 в тесте' : ''}</option>
          {/each}
        </select>
      </label>
      {#if hasRateLimit(active?.id)}<p class="text-xs text-neutral-200">В тесте GPT-OSS через Vercel звонок прервался из-за лимита запросов (429).</p>{/if}
      {#if busy}<p role="status">Сменить модель можно после ответа</p>{/if}
    {:catch}
      <p role="alert">Модели недоступны. Откройте список ещё раз.</p>
    {/await}
    {#if saving || notice}<p role="status">{saving ? 'Меняю модель…' : notice}</p>{/if}
  </CallVoice>
</div>

<style>
  button[aria-pressed] { min-height: 44px; border-radius: 9px; }
  button[aria-pressed=true] { background: #eee; color: #171717; }
  button[aria-pressed=false]:disabled { color: #999; }
  .selector :global(label) { display: flex; align-items: center; gap: .5rem; min-height: 44px; color: #ccc; }
  .selector :global(select) { min-width: 0; flex: 1; height: 44px; text-align: right; text-overflow: ellipsis; }
  .selector :global(select:not(.text-neutral-200)) { color: white; }
  .selector :global(select:disabled) { opacity: .7; }
  .selector :global(option) { background: #222; }
</style>
