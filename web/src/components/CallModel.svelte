<script>
  import { localModel, isChat } from '../../../server/call-model.js';
  import { selectRoute, nativeOnly, supportsRoute, callLabel } from '../call-route.js';
  import { ordered, hasRateLimit } from './call-order.js';
  import CallPicker from './CallPicker.svelte';
  import VoicePreview from './VoicePreview.svelte';

  let {connected, locked, realtime, catalog, route, onchoose, compact = false} = $props();
  const {id:model, voice, other} = $derived(route);
  const cascade = $derived(model.mode === 'cascade');
  const {direct:all, cascade:cloud} = $derived(catalog);
  const chat = $derived(isChat(model));
  const inputs = $derived(all.filter(m => isChat(m.id)));
  const direct = $derived(all.filter(m => !isChat(m.id)));
  const ready = $derived(cascade ? catalog.cascadeReady : catalog.directReady);
  const available = $derived(supportsRoute(catalog, model, voice));
  const models = $derived(cascade ? cloud.llm : chat ? inputs : direct);
  const current = $derived(cascade ? model.llm : model);
  const engine = $derived((cascade ? cloud.tts : direct).find(m => m.id === (cascade ? model.tts : model)));
  const disabled = $derived(!connected || locked || nativeOnly);
  const canCascade = $derived(cloud.asr.length && cloud.llm.length && cloud.tts.length);
  const missingParts = $derived([
    !cloud.asr.length && 'распознавание (ASR)',
    !cloud.llm.length && 'языковая модель (LLM)',
    !cloud.tts.length && 'озвучка с голосом (TTS)',
  ].filter(Boolean).join(', '));
  const modelLabel = $derived(cascade ? (compact ? 'Модель Cascade' : 'Модель (LLM)') : chat ? 'Распознавание' : 'Модель Native');
  const voices = item => ordered('voice', item.voices.map(id => ({id})));

  const missing = $derived(connected && other && (cascade ? catalog.directReady : catalog.cascadeReady)
    && !supportsRoute(catalog, other.id, other.voice));

  function choose(id, nextVoice) {
    if (!supportsRoute(catalog, id, nextVoice)) return;
    if (compact || (id?.mode === 'cascade' && (missing || (cascade && !available)))) {
      const label = (options, value) => callLabel(options.find(item => item.id === value));
      const details = typeof id === 'string'
        ? [(isChat(id) ? 'Голосовой чат с Secretary · ' : 'Native · ') + label(all, id)]
        : ['ASR · ' + label(cloud.asr, id.asr), 'LLM · ' + label(cloud.llm, id.llm), 'TTS · ' + label(cloud.tts, id.tts)];
      if (id?.llm?.startsWith('voice-pag/')) details.push('PAG на Host сохраняет запросы и ответы.');
      if (!confirm([...details, isChat(id) ? 'Озвучка · Piper на Host' : 'Голос · ' + nextVoice, '', 'Использовать в звонке? Возможна оплата по тарифу провайдера.'].join('\n'))) return;
    }
    onchoose(selectRoute(route,id,nextVoice));
  }

  const savedDirect = useChat => [other, route.alternate].find(item =>
    typeof item?.id === 'string' && isChat(item.id) === useChat);
  const savedNative = $derived(savedDirect(false));
  const replaceNative = $derived(cascade && !compact && direct.length && savedNative &&
    !supportsRoute(catalog, savedNative.id, savedNative.voice));

  function enableDirect(useChat) {
    const saved = savedDirect(useChat);
    if (saved && supportsRoute(catalog,saved.id,saved.voice)) return choose(saved.id,saved.voice);
    const item = (useChat ? inputs : direct)[0];
    if (saved && !compact && !confirm('Сохранённый маршрут недоступен. Выбрать ' + callLabel(item) + '? Аудио получит этот сервис. Возможна оплата.')) return;
    select('direct', item.id);
  }

  function enableCascade() {
    if (other?.id?.mode === 'cascade' && !missing) return choose(other.id, other.voice);
    if (!compact && cloud.llm[0].id.startsWith('voice-pag/') &&
        !confirm('Использовать PAG · ' + cloud.llm[0].name + '? PAG сохраняет запросы и ответы. Возможна оплата.')) return;
    const tts = cloud.tts[0];
    choose({mode:'cascade', asr:cloud.asr[0].id, llm:cloud.llm[0].id, tts:tts.id}, voices(tts)[0].id);
  }

  function select(kind, id) {
    if (disabled) return;
    if (kind === 'direct') {
      const item = all.find(m => m.id === id);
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
      <button aria-pressed={!!model && !cascade && !chat && available} disabled={disabled || !direct.length || replaceNative || (!cascade && !chat && !!model)}
        onclick={() => enableDirect(false)}>Native</button>
      <button aria-pressed={cascade && available} disabled={disabled || !canCascade || (cascade && available) }
        onclick={() => enableCascade()}>Cascade</button>
      <button class="col-span-2" aria-pressed={!!chat && available} disabled={disabled || !inputs.length || (chat && available)}
        onclick={() => enableDirect(true)}>Голосовой чат с Secretary</button>
    </div>
    {#if missing}
      <p>Один из сохранённых маршрутов недоступен. Для замены потребуется подтверждение.</p>
    {/if}
    {#if replaceNative}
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
    {#if connected && !locked && (all.length || canCascade)}
      <p>{compact ? 'Выберите режим, чтобы включить микрофон.' : 'Выберите режим для следующего звонка.'}</p>
    {:else if connected && !catalog.directReady}
      <p>Загружаю модели…</p>
    {/if}
  {:else if ready}
    {#if cascade}
      <p>ASR распознаёт речь, LLM отвечает, выбранный TTS озвучивает разговор и одобренные ответы Secretary.</p>
    {:else if chat}
      <p>{model === localModel ? 'Речь распознаёт Host.' : 'Аудио получает выбранный сервис распознавания.'} Отвечает основной чат Secretary. Озвучивает Piper на Host.</p>
    {:else if engine?.voices.length === 1 && voice === 'default'}
      <p>Live получает аудио и отвечает встроенным голосом. Передача поручений и ответов требует согласия. После новой реплики или закрытия запроса Live поздний ответ останется в чате.</p>
    {:else}
      <p>Модель получает аудио и отвечает своим голосом. Для поручений и передачи ответов Secretary требуется согласие.</p>
    {/if}
    {#if cascade}
      {@render selector('Распознавание (ASR)', 'asr', cloud.asr, model.asr)}
    {/if}
    {@render selector(modelLabel, cascade ? 'llm' : 'direct', models, current)}
    {#if compact && cascade}
      {@render selector('Озвучка (TTS)', 'tts', cloud.tts, model.tts)}
    {/if}
    {#if compact && engine}
      {@render selector('Голос', 'voice', voices(engine), voice)}
    {/if}
    {#if !compact}
      {#if cascade}
        {#if hasRateLimit(current)}<p>У этой модели ограничена частота запросов.</p>{/if}
        {@render selector('Озвучка (TTS)', 'tts', cloud.tts, model.tts)}
      {/if}
      {#if engine}
        {@render selector('Голос', 'voice', voices(engine), voice)}
      {/if}
      {#if !available}
        <p role="alert">Сохранённый выбор недоступен.{connected && !locked && (all.length || canCascade) ? ' Выберите доступный режим.' : ''}</p>
      {:else if !disabled && cascade}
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
