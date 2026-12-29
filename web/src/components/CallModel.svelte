<script>
  import { nativeOnly, supportsRoute, callLabel } from '../call-route.js';
  import { ordered, hasRateLimit } from './call-order.js';
  import CallPicker from './CallPicker.svelte';
  import VoicePreview from './VoicePreview.svelte';

  let {connected, locked, realtime, catalog, route, onchoose, compact = false} = $props();
  const {id:model, voice, other} = $derived(route);
  const cascade = $derived(model.mode === 'cascade');
  const {direct, cascade:cloud} = $derived(catalog);
  const ready = $derived(cascade ? catalog.cascadeReady : catalog.directReady);
  const available = $derived(supportsRoute(catalog, model, voice));
  const models = $derived(cascade ? cloud.llm : direct);
  const current = $derived(cascade ? model.llm : model);
  const engine = $derived((cascade ? cloud.tts : direct).find(m => m.id === (cascade ? model.tts : model)));
  const disabled = $derived(!connected || locked || nativeOnly);
  const canCascade = $derived(cloud.asr.length && cloud.llm.length && cloud.tts.length);
  const missingParts = $derived([
    !cloud.asr.length && 'распознавание (ASR)',
    !cloud.llm.length && 'языковая модель (LLM)',
    !cloud.tts.length && 'озвучка с голосом (TTS)',
  ].filter(Boolean).join(', '));
  const modelLabel = $derived(cascade ? (compact ? 'Модель Cascade' : 'Модель (LLM)') : 'Модель Native');
  const voices = item => ordered('voice', item.voices.map(id => ({id})));

  const missing = $derived(connected && other && (cascade ? catalog.directReady : catalog.cascadeReady)
    && !supportsRoute(catalog, other.id, other.voice));

  function choose(id, nextVoice) {
    if (!supportsRoute(catalog, id, nextVoice)) return;
    if (compact) {
      const label = (options, value) => callLabel(options.find(item => item.id === value));
      const details = typeof id === 'string'
        ? ['Native · ' + label(direct, id)]
        : ['ASR · ' + label(cloud.asr, id.asr), 'LLM · ' + label(cloud.llm, id.llm), 'TTS · ' + label(cloud.tts, id.tts)];
      if (id?.llm?.startsWith('voice-pag/')) details.push('PAG на Host сохраняет запросы и ответы.');
      if (!confirm([...details, 'Голос · ' + nextVoice, '', 'Использовать в звонке? Возможна оплата по тарифу провайдера.'].join('\n'))) return;
    }
    const previous = model && typeof id !== typeof model ? {id:model, voice} : other;
    onchoose({id, voice:nextVoice, other:previous});
  }

  function enableMode(useCascade) {
    if (other && useCascade !== cascade && !missing) return choose(other.id, other.voice);
    if (!useCascade) return select('direct', direct[0].id);
    if (!compact && cloud.llm[0].id.startsWith('voice-pag/') &&
        !confirm('Использовать PAG · ' + cloud.llm[0].name + '? PAG сохраняет запросы и ответы. Возможна оплата.')) return;
    const tts = cloud.tts[0];
    choose({mode:'cascade', asr:cloud.asr[0].id, llm:cloud.llm[0].id, tts:tts.id}, voices(tts)[0].id);
  }

  function select(kind, id) {
    if (disabled) return;
    if (kind === 'direct') {
      const item = direct.find(m => m.id === id);
      choose(id, item.voices.includes(voice) ? voice : item.voices[0]);
    } else if (kind === 'voice') {
      choose(model, id);
    } else {
      const next = {...model, [kind]:id};
      if (kind !== 'tts') return choose(next, voice);
      const tts = cloud.tts.find(m => m.id === id);
      choose(next, tts.voices.includes(voice) ? voice : voices(tts)[0].id);
    }
  }
</script>

{#snippet selector(label, kind, options, value)}
  {#if !compact}
    <CallPicker {label} {options} {value} {disabled} voice={kind === 'voice'} onchoose={id => select(kind, id)} />
  {:else}
    <label>
      <span>{kind === 'asr' || kind === 'tts' || kind === 'voice' ? label : 'Модель'}</span>
      <select aria-label={label} disabled={disabled || !options.length} value={value}
        onchange={e => {
          const id = e.currentTarget.value;
          e.currentTarget.value = value;
          select(kind, id);
        }}>
        {#if !options.some(o => o.id === value)}<option {value} disabled>Недоступно</option>{/if}
        {#if !options.some(item=>item.id===value)}<option disabled value={value}>Недоступно</option>{/if}
        {#each options as item}
          <option value={item.id}>{kind === "voice" ? item.id : callLabel(item)}</option>
        {/each}
      </select>
    </label>
  {/if}
{/snippet}

<div class="grid min-w-0 grid-cols-1 gap-1 rounded-2xl bg-neutral-900 p-3 text-left text-sm text-neutral-200 [color-scheme:dark]" class:compact>
  {#if !nativeOnly}
    <div class="grid grid-cols-2 gap-1 rounded-xl bg-black/50 p-1">
      <button aria-pressed={!!model && !cascade && available} disabled={disabled || !direct.length || (!cascade && !!model) || (cascade && missing)}
        onclick={() => enableMode(false)}>Native</button>
      <button aria-pressed={cascade && available} disabled={disabled || !canCascade || (cascade && available) || (compact && !cascade && missing)}
        onclick={() => enableMode(true)}>Cascade</button>
    </div>
    {#if missing && (compact || (cascade ? direct.length : canCascade))}
      <p>Сохранённые настройки {cascade ? 'Native' : 'Cascade'} недоступны. {compact ? 'Текущий режим сохранён. Другой вариант можно выбрать после звонка.' : cascade ? 'Выберите замену вручную.' : 'При выборе режима будут использованы первые доступные варианты.'}</p>
    {/if}
    {#if cascade && missing && !compact && direct.length}
      {@render selector('Модель Native', 'direct', direct, '')}
    {/if}
    {#if !connected}<p>Нет подключения</p>
    {:else}
      {#if catalog.directReady && !direct.length && !(compact && cascade && available)}<p>{catalog.directError ? 'Не удалось загрузить модели Native.' : 'Native — нет доступной модели с голосом.'}</p>{/if}
      {#if catalog.cascadeReady && !canCascade && !(compact && !cascade && available)}
        <p>{catalog.cascadeError ? 'Не удалось загрузить каталог Cascade.' : 'Для Cascade не хватает компонентов — ' + missingParts + '.'}</p>
      {/if}
    {/if}
  {/if}
  {#if !model}
    {#if connected && !locked && (direct.length || canCascade)}
      <p>{compact ? 'Выберите режим, чтобы включить микрофон.' : 'Выберите режим для следующего звонка.'}</p>
    {:else if connected && !catalog.directReady}
      <p>Загружаю модели…</p>
    {/if}
  {:else if ready}
    {#if cascade}
      <p>В разговоре работают выбранные LLM и TTS. Ответы Secretary озвучивает Host локально.</p>
    {:else}
      <p>{model === 'secretary-local' ? 'Host распознаёт речь локально.' : 'Native используется для распознавания. Выбранный голос не озвучивает ответы.'} Отвечает Secretary, озвучивает Host.</p>
    {/if}
    {#if compact && !available && cascade}
      {@render selector('Распознавание (ASR)', 'asr', cloud.asr, model.asr)}
      {@render selector('Озвучка (TTS)', 'tts', cloud.tts, model.tts)}
      {#if engine}{@render selector('Голос', 'voice', voices(engine), voice)}{/if}
    {/if}
    {#if !compact && cascade}
      {@render selector('Распознавание (ASR)', 'asr', cloud.asr, model.asr)}
    {/if}
    {@render selector(modelLabel, cascade ? 'llm' : 'direct', models, current)}
    {#if !compact}
      {#if cascade}
        {#if hasRateLimit(current)}<p>У этой модели ограничена частота запросов.</p>{/if}
        {@render selector('Озвучка (TTS)', 'tts', cloud.tts, model.tts)}
      {/if}
      {#if engine}
        {@render selector('Голос', 'voice', voices(engine), voice)}
      {/if}
      {#if !available}
        <p role="alert">Сохранённый выбор недоступен.{connected && !locked && (direct.length || canCascade) ? ' Выберите доступный режим.' : ''}</p>
      {:else if !disabled}
        {#key JSON.stringify([model, voice])}
          <VoicePreview {realtime} tts={model.tts} {voice} />
        {/key}
      {/if}
    {/if}
  {:else if connected}
    <p>Загружаю модели…</p>
  {/if}
</div>

<style>
  label {display:grid;grid-template-columns: minmax(0, 2fr) minmax(0, 3fr);align-items:center;gap:6px}
  select,button {border-radius:8px;min-height:44px;padding:4px}
  select {width:100%;background:#303030;text-overflow:ellipsis}
  button[aria-pressed=true] {background:#fafafa;color:#151515}
  :disabled:not([aria-pressed=true]) {opacity:.55}
  p {font-size:13px;color:#ccc}
  .compact {padding:5px; background:#ffffff08; border:1px solid #ffffff12; width:min(88vw,340px)}
  .compact label {padding-inline:7px; color:#bbb; font-size:12px}
  .compact select {background:transparent; color:white; font-size:13px; cursor:pointer}
  .compact option {background:#222}
  .compact button {border-radius:10px}
  .compact button[aria-pressed=true] {background:#ffe5a0; color:#261b0c}
  .compact p {padding:2px 6px; text-align:center; font-size:12px}
  .compact label {grid-template-columns:auto minmax(0, 1fr)}
</style>
