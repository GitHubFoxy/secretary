<script>
  import { untrack } from 'svelte';
  import { modelLabel } from '../agents.js';
  import Icon from './Icon.svelte';
  import { switchEditor, chooseCandidate, providerGroups, withReserve } from '../model-switch.js';

  let { pair, connected, request, onback } = $props();
  const modes = [
    ['ask', 'Спросить', 'Secretary спросит в чате, если выбраны модель, резерв и оба разрешения. Иначе агент подождёт.'],
    ['auto', 'Авто', 'Если поручение ещё не принято, агент продолжит с разрешённой моделью. Без обоих разрешений он подождёт.'],
    ['wait', 'Ждать', 'Агент подождёт до 24 часов. После этого автоматические попытки прекратятся.'],
  ];
  let candidates = $state([]);
  let sources = $state([]);
  let source = $state(null);
  let provider = $state('');
  let backup = $state('');
  let target;
  const groups = $derived(providerGroups(sources));
  const models = $derived(groups.find(g => g.key === provider)?.models ?? []);
  const choices = $derived(candidates.map(c => withReserve(c, settings?.reserve)));
  const backups = $derived(providerGroups(choices));
  const alternatives = $derived(backups.find(g => g.key === backup)?.models ?? []);
  let settings = $state(null);
  let busy = $state(false);
  let error = $state('');
  const candidate = $derived(choices.find(c => c.id === settings?.candidateId));
  const incomplete = $derived(settings?.mode !== 'wait' && (
    (settings?.candidateId != null && settings.allowContext && settings.equivalent && (!candidate?.available || settings.reserve == null)) ||
    (settings?.mode === 'auto' && (!candidate || !settings.allowContext || !settings.equivalent))
  ));

  const editor = switchEditor(command => request(command), state => {
    sources = state.sources;
    source = state.source;
    if (source) {
      target = source;
      provider = groups.find(g => g.models.some(m => m.sourceId === source.sourceId)).key;
    } else if (!sources.length) provider = '';
    settings = state.settings;
    candidates = state.candidates;
    backup = backups.find(g => g.models.some(m => m.id === settings?.candidateId))?.key ?? '';
    busy = state.busy;
    error = state.error;
  }, () => onback());

  $effect(() => {
    if (connected) untrack(() => editor.connect(target ?? pair));
    return editor.disconnect;
  });

  function labelFor(name, list) {
    const title = modelLabel(name);
    return title && !list.some(m => m.name !== name && modelLabel(m.name) === title) ? title : name;
  }

  function selectModel(sourceId) {
    target = null;
    editor.select(sourceId);
  }
  function changeProvider(key) {
    provider = key;
    selectModel(null);
  }
  function changeBackup(key) {
    backup = key;
    settings = chooseCandidate(settings, null);
  }
</script>

<main class="flex h-dvh flex-col bg-neutral-950 text-neutral-200" style:padding-bottom="var(--voice-preview-bottom, 0px)">
  <header class="flex items-center gap-2 border-b border-neutral-900 px-2 py-[7px] font-medium">
    <button class="icon-btn" aria-label="Назад" disabled={busy && !!settings} onclick={onback}><Icon name="back" /></button>
    <h1>Смена модели при лимите</h1>
  </header>
  <article class="mx-auto w-full max-w-[620px] flex-1 overflow-auto px-3.5 py-[18px] text-neutral-300">
    <div>
      <h2 class="font-medium text-neutral-100">Общее правило для модели</h2>
      <small class="mt-1">Для всех текущих и новых чатов, специалистов и исполнителей с этой моделью у выбранного провайдера. Действует на всех уровнях рассуждения.</small>
    </div>
    {#if !connected}
      <small role="status">Нет связи с Host</small>
    {:else if sources.length}
      <section>
        <small class="mb-[7px] uppercase">Основная модель</small>
        <div class="box">
          <label class="line">Провайдер
            <select aria-label="Основной провайдер" value={provider} disabled={busy && !!settings} onchange={event => changeProvider(event.currentTarget.value)}>
              <option value="">Выберите</option>
              {#each groups as group (group.key)}
                <option value={group.key}>{group.title}</option>
              {/each}
            </select>
          </label>
          <label class="line">Модель
            <select aria-label="Основная модель" value={source?.sourceId ?? ''} disabled={!provider || (busy && !!settings)} onchange={event => selectModel(event.currentTarget.value)}>
              <option value="">Выберите</option>
              {#each models as model (model.sourceId)}
                <option value={model.sourceId}>{labelFor(model.name, models)}</option>
              {/each}
            </select>
          </label>
        </div>
        {#if source && source.model.length > 20}<small class="mt-2">{source.model}</small>{/if}
      </section>
    {:else if !busy && !error}
      <small role="status">Нет доступных основных моделей.</small>
    {/if}
    {#if settings}
      <fieldset disabled={busy}>
        <div class="flex gap-1 rounded-xl bg-neutral-900 p-1">
          {#each modes as [mode, title]}
            <button class="flex-1 cursor-pointer rounded-[9px] py-[9px] text-[#aaa] aria-pressed:bg-[#303030] aria-pressed:text-white"
              aria-pressed={settings.mode === mode} onclick={() => settings.mode = mode}>{title}</button>
          {/each}
        </div>
        <small>{modes.find(([mode]) => mode === settings.mode)?.[2]}</small>
        {#if settings.mode !== 'wait'}
          <section>
            <small class="mb-[7px] uppercase">Резервная подписка</small>
            <div class="box">
              <label class="line">Провайдер
                <select aria-label="Резервный провайдер" value={backup} onchange={event => changeBackup(event.currentTarget.value)}>
                  <option value="">Не выбран</option>
                  {#each backups as group (group.key)}
                    <option value={group.key}>{group.title}</option>
                  {/each}
                </select>
              </label>
              <label class="line">Модель
                <select aria-label="Резервная модель и reasoning" disabled={!backup} value={settings.candidateId ?? ''} onchange={event => settings = chooseCandidate(settings, event.currentTarget.value || null)}>
                  <option value="">Не выбрана</option>
                  {#if settings.candidateId && !candidate}<option disabled value={settings.candidateId}>Недоступна</option>{/if}
                  {#each alternatives as c (c.id)}
                    <option value={c.id} disabled={!withReserve(c, 5).available}>{c.name} · {c.reasoning}{c.reason ? ' · ' + c.reason : ''}</option>
                  {/each}
                </select>
              </label>
              <label class="line">Оставить в резерве
                <select bind:value={settings.reserve}>
                  <option value={null}>Выберите</option>
                  {#each [5,10,20] as value}<option {value}>{value}%</option>{/each}
                </select>
              </label>
              <label class="line"><span>Передавать контекст<small>Другой провайдер получит до 100 000 символов истории.</small></span>
                <input type="checkbox" disabled={!candidate?.available && !settings.allowContext} bind:checked={settings.allowContext} />
              </label>
              <label class="line">Считаю замену равноценной<input type="checkbox" disabled={!candidate?.available && !settings.equivalent} bind:checked={settings.equivalent} /></label>
            </div>
            {#if candidate && !candidate.available}<small class="mt-2">{candidate.reason || 'Модель недоступна.'}</small>
            {:else if !choices.some(c => c.available)}<small class="mt-2">Нет доступных моделей по подписке.</small>{/if}
            <small class="mt-2.5">{candidate ? candidate.label + ' · ' + candidate.subscription + '.' : 'Только выбранная подписка.'} Платный API и покупка кредитов отключены.</small>
          </section>
        {/if}
        <small>Замена действует на одно поручение. Со следующей задачи вернётся основная модель.</small>
        <button class="btn w-full rounded-xl" disabled={!connected || incomplete || busy} onclick={() => connected && !incomplete && editor.save(settings)}>{busy ? 'Сохраняю…' : 'Сохранить'}</button>
      </fieldset>
    {:else if busy}
      <small role="status">Загружаю…</small>
    {:else if connected && error}
      <button class="btn" onclick={() => editor.connect(target ?? pair)}>Обновить список моделей</button>
    {/if}
    {#if error}<p role="alert" class="text-red-400">{error}</p>{/if}
  </article>
</main>

<style>
  main { font-size:.875rem; line-height:1.5; overflow-wrap:anywhere }
  fieldset { min-width:0 }
  article > *, fieldset > * { margin-bottom:14px }
  section { margin-top:18px }
  small { display:block; font-size:.8125rem; color:#a3a3a3 }
  .box { border:1px solid #262626; border-radius:15px; background:#111 }
  .line { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:13px }
  .line + .line { border-top:1px solid #262626 }
  select { text-overflow:ellipsis; min-width:0; max-width:54%; text-align:right; color:#ddd; cursor:pointer }
  option { background:#171717 }
  input { flex-shrink:0 }
  @media(max-width:380px) {
    header { gap:0; padding:6px 2px }
    .line { padding:10px }
  }
</style>
