<script module>
  let active;
</script>
<script>
  import DownloadCard from './DownloadCard.svelte';
  import Icon from './Icon.svelte';
  import { getContext, onMount } from 'svelte';
  import { sleepState } from './sleep-timer.js';
  let { src, file, video = false, round = false, poster = '', title = 'Медиафайл' } = $props();
  let media = $state(), playing = $state(false), current = $state(0), length = $state(0), speed = $state(1), timer = $state('off'), error = $state('');
  let player, hideTimer;
  let hidden = $state(false), full = $state(false);
  function reveal() {
    clearTimeout(hideTimer);
    hidden = false;
    if (video && !round && playing) hideTimer = setTimeout(() => hidden = true, 2500);
  }
  let deadline = null, originalVolume = 1;
  let key = $derived(`media:${src.split('?')[0]}`);
  const format = n => `${Math.floor((n || 0) / 60)}:${String(Math.floor((n || 0) % 60)).padStart(2, '0')}`;
  const positionsKey = getContext('storageKey')?.('media-positions');
  function save() {
    if (!positionsKey || !media?.readyState) return;
    try {
      const positions = JSON.parse(localStorage.getItem(positionsKey) || '{}');
      delete positions[key];
      if (media.currentTime > 0 && !media.ended) positions[key] = media.currentTime;
      localStorage.setItem(positionsKey, JSON.stringify(Object.fromEntries(Object.entries(positions).slice(-100))));
    } catch {}
  }
  function restore() {
    error = '';
    length = Number.isFinite(media.duration) ? media.duration : 0;
    if (!positionsKey) return;
    try {
      const position = JSON.parse(localStorage.getItem(positionsKey) || '{}')[key];
      if (position > 0 && position < length) { media.currentTime = position; return; }
    } catch {}
    // Перемотка снимает стандартную заставку WebView и запрашивает первый кадр.
    if (video && !poster && length && media.paused) media.currentTime = 0;
  }
  function selectTimer(value) {
    media.volume = originalVolume;
    timer = value;
    deadline = value === 'off' || value === 'end' ? null : Date.now() + Number(value) * 60000;
    tick();
  }
  function tick() {
    const state = sleepState(deadline);
    if (state.expired) { media.pause(); save(); selectTimer('off'); }
    else if (!media.paused && (deadline || timer === 'end')) {
      const factor = timer === 'end' && length ? Math.max(0, Math.min(1, (length - media.currentTime) / media.playbackRate / 10)) : state.volume;
      media.volume = originalVolume * factor;
    }
  }
  function play() {
    media.play().catch(reason => {
      if (reason.name !== 'AbortError') error = 'Не удалось начать воспроизведение';
    });
  }
  function onPlay() {
    if (active && active !== media) active.pause();
    active = media; playing = true; error = ''; reveal();
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({ title });
      for (const [action, handler] of Object.entries({ play, pause: () => media.pause(), seekbackward: () => seek(-10), seekforward: () => seek(10), seekto: e => { if (e.seekTime != null) media.currentTime = e.seekTime; } })) {
        try { navigator.mediaSession.setActionHandler(action, handler); } catch {}
      }
      navigator.mediaSession.playbackState = 'playing';
    }
    tick();
  }
  function seek(delta) { media.currentTime = Math.max(0, Math.min(length, media.currentTime + delta)); }
  function pause() { playing = false; reveal(); media.volume = originalVolume; save(); if (active === media && 'mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused'; }
  function ended() { save(); selectTimer('off'); }
  async function fullscreen() {
    try {
      if (full) await document.exitFullscreen();
      else await (round ? media : player).requestFullscreen();
    } catch { error = 'Полный экран недоступен'; }
  }
  function metadata() {
    if (media.readyState === 0 && media.networkState !== 2) {
      media.preload = 'metadata';
      media.load();
    }
  }
  $effect(() => {
    if (timer === 'off') return;
    const interval = setInterval(tick, 250);
    return () => clearInterval(interval);
  });
  $effect(() => {
    if (!playing) return;
    const saving = setInterval(save, 5000);
    return () => clearInterval(saving);
  });
  onMount(() => {
    const visibility = () => { tick(); save(); };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', save);
    return () => { clearTimeout(hideTimer); save(); document.removeEventListener('visibilitychange', visibility); window.removeEventListener('pagehide', save); if (active === media) { active = null; if ('mediaSession' in navigator) { for (const action of ['play', 'pause', 'seekbackward', 'seekforward', 'seekto']) { try { navigator.mediaSession.setActionHandler(action, null); } catch {} } navigator.mediaSession.playbackState = 'none'; } } };
  });
</script>
{#snippet movie()}
  <video bind:this={media} {src} {poster} playsinline preload="none" class={round ? "size-[170px] rounded-full object-cover" : "block max-h-[60dvh] object-contain"} onloadedmetadata={restore} ontimeupdate={() => { current = media.currentTime; }} onplay={onPlay} onpause={pause} onended={ended} onerror={() => error = 'Не удалось загрузить файл'}><track kind="captions" /></video>
{/snippet}

<div role="group" aria-label={title} bind:this={player} onfullscreenchange={() => { full = document.fullscreenElement === player; reveal(); }}
  class="relative my-2 max-w-full overflow-hidden rounded-xl text-sm text-neutral-100"
  class:attachment={video && !round} class:music={!video || round}
  onpointermove={e => { if (e.pointerType === 'mouse') reveal(); }} onpointerdown={reveal} onfocusin={reveal}>
  {#if video}
    {@render movie()}
    {#if !round}
      <button type="button" class="absolute inset-0 size-full cursor-pointer" aria-label="Показать управление" onclick={reveal}></button>
    {/if}
  {:else}
    <audio bind:this={media} {src} preload="none" onloadedmetadata={restore} ontimeupdate={() => { current = media.currentTime; }} onplay={onPlay} onpause={pause} onended={ended} onerror={() => error = 'Не удалось загрузить файл'}></audio>
  {/if}
  {#snippet settings()}
    <select aria-label="Скорость" bind:value={speed} onchange={() => media.playbackRate = Number(speed)}>
      {#each [1, 1.25, 1.5, 2] as rate}<option value={rate}>{rate}×</option>{/each}
    </select>
    <select aria-label="Таймер сна" value={timer} onchange={e => selectTimer(e.currentTarget.value)}>
      <option value="off">Таймер</option><option value="15">15 мин</option><option value="30">30 мин</option><option value="60">60 мин</option><option value="end">До конца</option>
    </select>
  {/snippet}
  {#snippet expand()}
    <button type="button" class="expand" aria-label={full ? 'Выйти из полноэкранного режима' : 'Полный экран'} onclick={fullscreen}><Icon name="expand" class="size-5" /></button>
  {/snippet}
  <div class:overlay={video && !round} class:faded={hidden && !error}>
    {#if !round}
      <div class="flex items-center gap-1">
        {#if video}{@render settings()}
        {:else}<strong class="min-w-0 flex-1 truncate px-2 font-medium" title={title}>{title}</strong>{/if}
        {#if file?.id}<div class="ml-auto"><DownloadCard {file} compact /></div>{/if}
      </div>
    {/if}
    <div class="transport flex flex-wrap items-center justify-center gap-2">
      <button type="button" disabled={!length} aria-label="Назад на 10 секунд" onclick={() => seek(-10)}>−10</button>
      <button type="button" class="rounded-full bg-white/20" aria-label={playing ? 'Пауза' : 'Воспроизвести'} onclick={() => playing ? media.pause() : play()}><Icon name={playing ? 'pause' : 'play'} class="size-6" /></button>
      <button type="button" disabled={!length} aria-label="Вперёд на 10 секунд" onclick={() => seek(10)}>+10</button>
      {#if !video || round}<div class="flex items-center gap-2">{@render settings()}</div>{/if}
      {#if round}{@render expand()}{/if}
    </div>
    <div class="flex items-center gap-2 px-1 text-xs tabular-nums">
      {#if !length}
        <button class="min-h-11" type="button" onclick={metadata}>Показать длительность</button>
      {:else}
      <span>{format(current)}</span>
      <input class="h-11 min-w-0 flex-1 cursor-pointer accent-violet-400" type="range" aria-label="Позиция воспроизведения" min="0" max={length || 0} step="0.1" value={current} oninput={e => media.currentTime = Number(e.currentTarget.value)} />
      <span>{format(length)}</span>
      {/if}
      {#if video && !round}{@render expand()}{/if}
    </div>
    {#if error}<p role="alert" class="bg-black/80 p-1 text-center text-xs text-red-300">{error}</p>{/if}
  </div>
</div>

<style>
  .music { width: 22rem; background: var(--color-neutral-900); padding: .5rem; }
  .attachment { width: fit-content; min-width: min(100%, 15rem); background: black; }
  .attachment video { min-height: 10.5rem; max-width: min(100%, 26rem); margin: auto; }
  .attachment:fullscreen, .attachment:fullscreen video { width: 100%; height: 100%; max-height: none; border-radius: 0; }
  .overlay {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    padding: .25rem .5rem;
    background: linear-gradient(#000b, transparent 40%, transparent 60%, #000c);
    transition: opacity .2s;
  }
  .faded:not(:has(:focus-visible, :active)) { opacity: 0; pointer-events: none; }
  .transport button, select, .expand {
    display: grid;
    place-items: center;
    min-width: 44px;
    min-height: 44px;
    cursor: pointer;
  }
  select { max-width: 5rem; color-scheme: dark; }
  .overlay select { text-shadow: 0 1px 3px black; }
  .overlay .transport button { background: #0008; border-radius: 50%; }
</style>
