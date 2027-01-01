<script>
  import { getContext } from 'svelte';
  import { active } from '../downloads.js';
  import { fileSize } from '../file-size.js';
  import { fileUrl } from '../attachment.js';
  import Icon from './Icon.svelte';
  let { file, compact = false } = $props();
  const compactClass = 'grid size-11 shrink-0 cursor-pointer place-items-center rounded-full bg-black/50 text-white hover:bg-black/75';
  const downloads = getContext('downloads');
  let item = $derived($downloads.find(row => row.id === file.id));
  let running = $derived(item && (active(item) || item.status === 'saving'));
  let percent = $derived(running && item.size ? Math.floor(item.progress * 100 / item.size) : 0);
</script>

{#if downloads.legacy}
  <a class={compact ? compactClass : "flex items-center gap-2 rounded-lg bg-neutral-800 px-3 py-2"} aria-label={`Скачать ${file.name}`} download={file.name}
    href={fileUrl(file) + '?download'}>
    {#if !compact}
      <Icon name="file" class="size-6 shrink-0" />
      <span class="break-all text-sm">{file.name} · {fileSize(file.size)}</span>
    {/if}
    <Icon name="download" class="size-5 shrink-0" /><span class="sr-only">Скачать</span>
  </a>
{:else}
  <button type="button" class={compact ? compactClass : "flex max-w-full items-center gap-2 rounded-lg bg-neutral-800 px-3 py-2 text-left text-neutral-100 hover:bg-neutral-700"}
    title={item?.error || file.name}
    aria-label={running ? `Открыть загрузки, ${file.name}, ${percent}%` : `Скачать ${file.name}`}
    onclick={() => running ? downloads.open() : downloads.start(file)}>
    {#if compact}
      {#if running}<span class="text-xs">{percent}%</span>
      {:else if item?.error}<span role="alert" class="text-red-300">!<span class="sr-only">{item.error}</span></span>
      {:else}<Icon name="download" class="size-5" />{/if}
    {:else}
      <Icon name="file" class="size-6 shrink-0" />
      <span class="min-w-0">
        <span class="block break-all text-sm">{file.name}</span>
        <span class="text-xs text-neutral-400">{fileSize(file.size)}{#if running} · {percent}%{/if}</span>
        {#if item?.error}<span class="block text-xs text-red-300" role="alert">{item.error}</span>{/if}
      </span>
      <span class="ml-2 grid size-8 shrink-0 place-items-center text-neutral-400">
        {#if running}
          <span class="size-5 animate-spin rounded-full border-2 border-violet-400 border-t-transparent motion-reduce:animate-none"></span>
        {:else}<Icon name="download" class="size-5" />{/if}
      </span>
    {/if}
  </button>
{/if}
