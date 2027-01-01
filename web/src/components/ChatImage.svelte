<script>
  import ImageViewer from './ImageViewer.svelte';
  let { src, original, name, fallback, overlay, fill = false } = $props();
  let failed = $state(false);
  let menu = $state(false);
  let viewing = $state(false);
  let hold, held;
  const title = $derived(name && !/^(?:full|image|photo|img|screenshot|clipboard-image|blob|[0-9a-f-]{24,})(?:[-_ ]?\d+)*(?:\.\w+)?$/i.test(name) ? name : '');

  function open(actions = false) {
    menu = actions && !!original;
    viewing = true;
  }

  // Leave native scrolling and pinch zoom enabled. Some WebViews never fire contextmenu.
  function begin(event) {
    held = false;
    clearTimeout(hold);
    if (original && event.touches.length === 1) hold = setTimeout(() => { held = true; open(true); }, 550);
  }
  function cancel() { clearTimeout(hold); }
  function end(event) {
    cancel();
    // Suppress the synthetic click on the menu just opened under the finger.
    if (held && event.cancelable) event.preventDefault();
  }
  function context(event) {
    if (!original) return;
    event.preventDefault();
    held = true;
    cancel();
    open(true);
  }
  $effect(() => cancel);
</script>

{#if failed && fallback}
  {@render fallback()}
{:else}
  <button type="button" class:fill class="block max-w-full cursor-zoom-in select-none rounded-lg" aria-label="Открыть изображение"
    onclick={() => { if (!viewing) open(); }} oncontextmenu={context}
    ontouchstart={begin} ontouchmove={cancel} ontouchend={end} ontouchcancel={cancel}>
    <img loading="lazy" decoding="async" class="max-h-80 max-w-full rounded-lg" draggable="false" {src} alt={name || 'Прикреплённое изображение'} onerror={() => failed = true} />
  </button>
  {#if overlay}<div class="absolute right-1 top-1">{@render overlay()}</div>{/if}
  {#if viewing}
    <ImageViewer src={original || src} alt={title || 'Изображение'} onclose={() => { cancel(); viewing = menu = false; }}
      {context} {begin} {cancel} {end}>
      {#snippet actions()}
        {#if original}
          <button type="button" class="size-11 text-2xl" aria-label="Действия с изображением" aria-expanded={menu} onclick={() => menu = !menu}>⋯</button>
          {#if menu}
            <button type="button" class="absolute inset-x-0 bottom-0 top-14 z-10" aria-label="Скрыть меню" onclick={() => menu = false}></button>
            <a class="absolute right-2 top-14 z-20 rounded-xl bg-neutral-800 px-4 py-3" href={original + '?download'} download={name} onclick={() => menu = false}>Скачать оригинал</a>
          {/if}
        {/if}
      {/snippet}
    </ImageViewer>
  {/if}
{/if}

<style>
  .fill {
    width: 100%;
    contain: inline-size;
    contain-intrinsic-inline-size: 15rem;
  }
  .fill img { width: 100%; height: auto; max-height: none; }
</style>
