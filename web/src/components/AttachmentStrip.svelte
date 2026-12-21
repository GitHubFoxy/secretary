<script>
  import Icon from './Icon.svelte';
  import ImageViewer from './ImageViewer.svelte';
  import { fileSize } from '../file-size.js';

  let { images, onremove, onretry, onedit } = $props();
  let viewed = $state(null);
</script>

{#if images.length}
  <div class="mx-auto mb-2 flex max-w-3xl gap-2 overflow-x-auto overscroll-x-contain">
    {#each images as image (image.ready)}
      <div class="relative h-24 shrink-0 overflow-hidden rounded-xl bg-neutral-800">
        {#if image.file}
          <div class="flex h-full w-52 items-center gap-2 px-3 pr-11">
            <Icon name="file" class="size-6 shrink-0" />
            <span class="min-w-0">
              <span class="block truncate text-sm" title={image.name}>{image.name}</span>
              <span class="text-xs text-neutral-400">{fileSize(image.size)}</span>
            </span>
          </div>
        {:else if image.video}
          <video class="size-24 object-cover" src={image.url} muted playsinline preload="metadata"></video>
          <span class="absolute left-1 top-1 rounded bg-black/60 p-1"><Icon name="video" class="size-4" /></span>
        {:else}
          <button type="button" class="block size-24" aria-label={'Открыть ' + image.name} onclick={() => viewed = image}>
            <img class="size-full object-cover" src={image.url} alt={image.name} />
          </button>
          <button type="button" class="absolute left-0 top-0 rounded bg-black/80 p-2 text-xs" aria-label="Разметить изображение" onclick={() => onedit(image)}>Правка</button>
        {/if}
        {#if image.processing}
          <span role="status" class="pointer-events-none absolute inset-x-0 bottom-0 bg-black/75 py-1 text-center text-xs">Обработка…</span>
        {/if}
        {#if image.error && image.prepare}
          <button type="button" class="absolute inset-x-0 bottom-0 h-11 bg-red-950 text-sm text-red-100" onclick={() => onretry(image)}>Повторить</button>
        {/if}
        <button type="button" class="absolute right-0 top-0 grid size-11 place-items-center" aria-label={'Удалить вложение ' + (image.name || "видео")} onclick={() => onremove(image)}>
          <span class="rounded-full bg-black/80 p-1.5 text-white"><Icon name="close" class="size-4" /></span>
        </button>
      </div>
    {/each}
  </div>
  <div class="mx-auto max-h-20 max-w-3xl overflow-y-auto text-sm text-red-300">
    {#each images.filter(item => item.error) as image}
      <p role="alert" class="break-words">{image.name || 'Видео'} — {image.error}</p>
    {/each}
  </div>
{/if}
{#if viewed}
  <ImageViewer src={viewed.url} alt={viewed.name} onclose={() => viewed = null} />
{/if}
