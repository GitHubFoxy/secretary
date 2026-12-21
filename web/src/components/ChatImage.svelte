<script>
  import Icon from './Icon.svelte';
  let { src, original, name, fallback } = $props();
  let failed = $state(false);
  let menu = $state(false);
  let dialog = $state();
  let viewing = $state(false);
  let hold, held;
  const title = $derived(name && !/^(?:full|image|photo|img|screenshot|clipboard-image|blob|[0-9a-f-]{24,})(?:[-_ ]?\d+)*(?:\.\w+)?$/i.test(name) ? name : '');

  function open(actions = false) {
    menu = actions && !!original;
    viewing = true;
    if (!dialog.open) dialog.showModal();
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
  <button type="button" class="block max-w-full cursor-zoom-in select-none rounded-lg" aria-label="Открыть изображение"
    onclick={() => { if (!dialog.open) open(); }} oncontextmenu={context}
    ontouchstart={begin} ontouchmove={cancel} ontouchend={end} ontouchcancel={cancel}>
    <img class="max-h-80 max-w-full rounded-lg" draggable="false" {src} alt={name || 'Прикреплённое изображение'} onerror={() => failed = true} />
  </button>
  <dialog bind:this={dialog} onclose={() => { cancel(); viewing = menu = false; }} aria-label="Просмотр изображения" class="fixed whitespace-normal inset-0 m-auto w-fit max-w-[96vw] rounded-2xl bg-neutral-950 text-white backdrop:bg-black/85"
    oncancel={e => { if (menu) { e.preventDefault(); menu = false; } }}>
    <header class="relative flex items-center justify-between gap-1 px-2 py-1">
      <span class="min-w-0 flex-1 truncate pl-2 text-xs text-neutral-400">{title}</span>
      {#if original}
        <button type="button" class="size-11 shrink-0 rounded-full text-2xl hover:bg-neutral-800" aria-label="Действия с изображением"
          aria-expanded={menu} onclick={() => menu = !menu}>⋯</button>
        {#if menu}
          <a class="absolute right-2 top-full z-10 flex items-center gap-3 whitespace-nowrap rounded-xl border border-neutral-700 bg-neutral-900 px-4 py-3 text-sm shadow-lg hover:bg-neutral-800"
            href={original + '?download'} download={name} onclick={() => menu = false}>
            <Icon name="download" class="size-4" />Скачать оригинал
          </a>
        {/if}
      {/if}
      <button type="button" class="icon-btn shrink-0" aria-label="Закрыть" onclick={() => dialog.close()}><Icon name="close" /></button>
    </header>
    <div role="group" oncontextmenu={context} ontouchstart={begin} ontouchmove={cancel} ontouchend={end} ontouchcancel={cancel}
      class="grid min-h-24 min-w-[min(16rem,94vw)] place-items-center">
      {#if menu}
        <button class="absolute inset-x-0 bottom-0 top-[52px]" aria-label="Скрыть меню" onclick={() => menu = false}></button>
      {/if}
      {#if viewing}<img class="max-h-[76dvh] max-w-[94vw] object-contain" src={original || src} alt={name || 'Изображение'} />{/if}
    </div>
  </dialog>
{/if}
