<script>
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';
  import { harnessInfo, modelLabel } from '../agents.js';
  import { switchDraft, chooseCandidate } from '../model-switch.js';

  let { agent, connected, request, onback } = $props();
  const modes = [
    ['ask', 'Спросить', 'Перед сменой модели Secretary спросит в чате.'],
    ['auto', 'Авто', 'Если поручение ещё не принято, агент продолжит с разрешённой моделью. Без обоих разрешений он подождёт.'],
    ['wait', 'Ждать', 'Агент подождёт до 24 часов. Затем продолжить можно вручную.'],
  ];
  let settings = $state(null);
  let candidates = $state([]);
  let busy = $state(false);
  let error = $state('');
  const candidate = $derived(candidates.find(c => c.id === settings?.candidateId));
  const incomplete = $derived(settings?.mode !== 'wait' && (
    (settings?.candidateId != null && (!candidate?.available || settings.reserve == null)) ||
    (settings?.mode === 'auto' && (!candidate || !settings.allowContext || !settings.equivalent))
  ));

  async function submit(save) {
    if (busy || !connected || (save && incomplete)) return;
    busy = true;
    error = '';
    const id = agent.id;
    try {
      const result = await request(save ? {type:'saveSwitchSettings', id, settings} : {type:'switchSettings', id});
      if (result.id !== id || !result.settings || !Array.isArray(result.candidates)) throw new Error('Не удалось получить настройки агента');
      settings = switchDraft(result.settings);
      candidates = result.candidates;
      if (save) onback();
    } catch (err) {
      error = err.message;
    } finally {
      busy = false;
    }
  }
  onMount(() => { submit(false); });
</script>

<main class="flex h-dvh flex-col bg-neutral-950 text-neutral-200" style:padding-bottom="var(--voice-preview-bottom, 0px)">
  <header class="flex items-center gap-2 border-b border-neutral-900 px-2 py-[7px] font-medium">
    <button class="icon-btn" aria-label="Назад" disabled={busy && !!settings} onclick={onback}><Icon name="back" /></button>
    <h1>Смена модели при лимите</h1>
  </header>
  <article class="mx-auto w-full max-w-[620px] flex-1 overflow-auto px-3.5 py-[18px] text-neutral-300">
    <small>Профиль / Агенты / {agent.name || 'Сессия'} · #{agent.id}</small>
    {#if !connected}<small role="status">Нет связи с Host</small>{/if}
    {#if settings}
      <fieldset disabled={busy}>
        <div class="flex gap-1 rounded-xl bg-neutral-900 p-1">
          {#each modes as [mode, title]}
            <button class="flex-1 cursor-pointer rounded-[9px] py-[9px] text-[#aaa] aria-pressed:bg-[#303030] aria-pressed:text-white"
              aria-pressed={settings.mode === mode} onclick={() => settings.mode = mode}>{title}</button>
          {/each}
        </div>
        <small>{modes.find(([mode]) => mode === settings.mode)?.[2]}</small>
        <div class="box">
          <div class="line">Основная модель<span>{harnessInfo(agent.harness).title} · {modelLabel(agent.model)}{agent.reasoning ? ' · ' + agent.reasoning : ''}</span></div>
          <div class="line">После замены<small>Основная модель со следующей задачи</small></div>
        </div>
        {#if settings.mode !== 'wait'}
          <section>
            <small class="mb-[7px] uppercase">Резервная подписка</small>
            <div class="box">
              <label class="line">Модель
                <select aria-label="Резервная модель" value={settings.candidateId ?? ''} onchange={event => settings = chooseCandidate(settings, event.currentTarget.value || null)}>
                  <option value="">Не выбрана</option>
                  {#if settings.candidateId && !candidate}<option disabled value={settings.candidateId}>Недоступна</option>{/if}
                  {#each candidates as c (c.id)}
                    <option value={c.id} disabled={!c.available}>{c.label}{c.reason ? ' · ' + c.reason : ''}</option>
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
                <input type="checkbox" disabled={!candidate?.available} bind:checked={settings.allowContext} />
              </label>
              <label class="line">Считаю замену равноценной<input type="checkbox" disabled={!candidate?.available} bind:checked={settings.equivalent} /></label>
            </div>
            {#if candidate && !candidate.available}<small class="mt-2">{candidate.reason || 'Модель недоступна.'}</small>
            {:else if !candidates.some(c => c.available)}<small class="mt-2">Нет доступных моделей по подписке.</small>{/if}
            <small class="mt-2.5">{candidate ? candidate.label + ' · ' + candidate.subscription + '.' : 'Только выбранная подписка.'} Платный API и покупка кредитов отключены.</small>
          </section>
        {/if}
        <button class="btn w-full rounded-xl" disabled={!connected || incomplete || busy} onclick={() => submit(true)}>{busy ? 'Сохраняю…' : 'Сохранить'}</button>
      </fieldset>
    {:else if busy}
      <small role="status">Загружаю…</small>
    {:else}
      <button class="btn" disabled={!connected} onclick={() => submit(false)}>Загрузить настройки</button>
    {/if}
    {#if error}<p role="alert" class="text-red-400">{error}</p>{/if}
  </article>
</main>

<style>
  main { font-size:14px; line-height:1.5; overflow-wrap:anywhere }
  article > *, fieldset > * { margin-bottom:14px }
  section { margin-top:18px }
  small { display:block; font-size:12px; color:#a3a3a3 }
  .box { border:1px solid #262626; border-radius:15px; background:#111 }
  .line { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:13px }
  .line + .line { border-top:1px solid #262626 }
  .line > span:last-child, .line > small { max-width:55%; text-align:right }
  select { text-overflow:ellipsis; min-width:0; max-width:54%; text-align:right; color:#ddd; cursor:pointer }
  option { background:#171717 }
  input { flex-shrink:0 }
  @media(max-width:380px) {
    header { gap:0; padding:6px 2px }
    .line { padding:10px }
  }
</style>
