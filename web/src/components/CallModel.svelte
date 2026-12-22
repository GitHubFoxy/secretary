<script>
  import { nativeOnly, supportsRoute } from '../call-route.js';
  import { ordered, hasRateLimit } from './call-order.js';
  import VoicePreview from './VoicePreview.svelte';

  let {connected, locked, realtime, catalog, model, voice, onchoose, compact = false} = $props();
  const cascade = $derived(model.mode === 'cascade');
  const {direct, cascade:cloud} = $derived(catalog);
  const ready = $derived(cascade ? catalog.cascadeReady : catalog.directReady);
  const available = $derived(supportsRoute(catalog, model, voice));
  const models = $derived(cascade ? cloud.llm : direct);
  const current = $derived(cascade ? model.llm : model);
  const engine = $derived((cascade ? cloud.tts : direct).find(m => m.id === (cascade ? model.tts : model)));
  const disabled = $derived(!connected || locked || nativeOnly);
  const canCascade = $derived(cloud.asr.length && cloud.llm.length && cloud.tts.length);
  const modelLabel = $derived(compact ? (cascade ? 'Cascade' : 'Native') : (cascade ? 'Модель (LLM)' : 'Модель Native'));
  const voices = item => ordered('voice', item.voices.map(id => ({id})));

  function select(kind, id) {
    if (disabled) return;
    if (kind === 'direct') {
      const item = direct.find(m => m.id === id);
      onchoose(id, item.voices.includes(voice) ? voice : item.voices[0]);
    } else if (kind === 'voice') {
      onchoose(model, id);
    } else {
      const next = {...model, [kind]:id};
      if (kind !== 'tts') return onchoose(next, voice);
      const tts = cloud.tts.find(m => m.id === id);
      onchoose(next, tts.voices.includes(voice) ? voice : voices(tts)[0].id);
    }
  }

  function enableCascade() {
    const tts = cloud.tts[0];
    onchoose({mode:'cascade', asr:cloud.asr[0].id, llm:cloud.llm[0].id, tts:tts.id}, voices(tts)[0].id);
  }
</script>

{#snippet selector(label, kind, options, value)}
  <label>
    <span>{label}</span>
    <select disabled={disabled || !options.length} value={value}
      onchange={e => {
        const id = e.currentTarget.value;
        e.currentTarget.value = value;
        select(kind, id);
      }}>
      {#if !options.some(o => o.id === value)}<option {value} disabled>Недоступно</option>{/if}
      {#each options as item}
        <option value={item.id}>{item.name || item.id}</option>
      {/each}
    </select>
  </label>
{/snippet}

<div class="grid gap-2 rounded-2xl bg-neutral-900 p-3 text-left text-sm text-neutral-200 [color-scheme:dark]" class:compact>
  {#if !nativeOnly}
    <div class="grid grid-cols-2 gap-1 rounded-xl bg-black/50 p-1">
      <button aria-pressed={!!model && !cascade && available} disabled={disabled || !direct.length || (!cascade && available)}
        onclick={() => select('direct', direct[0].id)}>Native GPT-Live</button>
      <button aria-pressed={cascade && available} disabled={disabled || !canCascade || (cascade && available)}
        onclick={enableCascade}>Cascade</button>
    </div>
    {#if !connected}<p>Нет подключения</p>
    {:else}
      {#if catalog.directReady && !direct.length}<p>{catalog.directError ? 'Не удалось загрузить модели Native.' : 'Native недоступен.'}</p>{/if}
      {#if catalog.cascadeReady && !canCascade}
        <p>{catalog.cascadeError ? 'Не удалось загрузить каталог Cascade.' : 'Для Cascade не хватает облачных моделей.'}</p>
      {/if}
    {/if}
  {/if}
  {#if !model}
    <p>{compact ? 'Выберите режим, чтобы включить микрофон.' : 'Выберите режим звонка.'}</p>
  {:else if ready}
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
        <p role="alert">Сохранённый выбор недоступен. Выберите режим заново.</p>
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
  .compact {padding:0 6px;background:transparent;width:min(78vw,320px)}
  .compact label {grid-template-columns:auto minmax(0,1fr)}
</style>
