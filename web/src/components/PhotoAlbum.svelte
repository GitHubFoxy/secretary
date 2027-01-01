<script>
  import DownloadCard from './DownloadCard.svelte';
  import Icon from './Icon.svelte';
  import ImageViewer from './ImageViewer.svelte';

  let { photos } = $props();
  let index = $state(-1);
  const current = $derived(photos[index]);
</script>

<div role="group" aria-label="Фотоальбом" class="album w-[26rem] max-w-full">
  <div class="tiles grid gap-1" class:many={photos.length > 4}>
    {#each photos as photo, i}
      <button type="button" class="min-w-0 cursor-zoom-in self-start rounded-xl text-left"
        data-reply={photo.cursor} data-seen={photo.seenAt != null || undefined}
        aria-label={`Открыть фото ${i+1} из ${photos.length}. ${photo.caption || photo.alt || photo.name || ""}`}
        onclick={() => index = i}>
        <img class="aspect-square w-full rounded-xl bg-neutral-900 object-cover"
          loading="lazy" decoding="async" draggable="false" alt={photo.alt} src={photo.thumb || photo.src} />
        {#if photo.caption}
          <span class="line-clamp-3 whitespace-pre-wrap px-1 py-0.5 text-xs leading-4 [overflow-wrap:anywhere]">{photo.caption}</span>
        {/if}
      </button>
    {/each}
  </div>
</div>

{#if current}
  <ImageViewer src={current.src} alt={current.alt} caption={current.caption}
    previous={index > 0 ? () => index-- : null}
    next={index < photos.length - 1 ? () => index++ : null}
    onclose={() => index = -1}>
    {#snippet actions()}
      <span aria-live="polite" class="whitespace-nowrap text-sm tabular-nums">{index+1} из {photos.length}</span>
      {#if current.original?.id}
        <DownloadCard file={current.original} compact />
      {:else}
        <a aria-label="Скачать оригинал" class="grid size-11 shrink-0 place-items-center"
          href={current.src} download={current.name || ''}><Icon name="download" /></a>
      {/if}
    {/snippet}
  </ImageViewer>
{/if}

<style>
  .album { container-type:inline-size; }
  .tiles { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .tiles button:where(:last-child:nth-child(odd)) { grid-column:span 2; }
  .tiles button:where(:last-child:nth-child(odd)) img { aspect-ratio:2; }

  @container (min-width: 21rem) {
    .tiles.many { grid-template-columns:repeat(6,minmax(0,1fr)); }
    .tiles.many button { grid-column:span 2; }
    .tiles.many button img { aspect-ratio:1; }
    .tiles.many button:nth-child(3n+1):nth-last-child(2),
    .tiles.many button:last-child:nth-child(3n+2) { grid-column:span 3; }
    .tiles.many button:last-child:nth-child(3n+1) { grid-column:span 6; }
    .tiles.many button:last-child:nth-child(3n+1) img { aspect-ratio:3; }
  }
</style>
