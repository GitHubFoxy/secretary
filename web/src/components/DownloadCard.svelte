<script>
  import { getContext } from 'svelte';
  import { active } from '../downloads.js';
  import { fileSize } from '../file-size.js';
  import Icon from './Icon.svelte';
  let { file } = $props();
  const downloads = getContext('downloads');
  let item = $derived($downloads.find(row => row.id === file.id));
  let running = $derived(item && (active(item) || item.status === 'saving'));
  let percent = $derived(running && item.size ? Math.floor(item.progress * 100 / item.size) : 0);
</script>

{#if downloads.legacy}
  <a class="flex items-center gap-2 rounded-lg bg-neutral-800 px-3 py-2" download={file.name}
    href={`/files/${file.id}/${encodeURIComponent(file.name)}?download`}>
    <Icon name="file" class="size-6 shrink-0" />
    <span class="break-all text-sm">{file.name} · {fileSize(file.size)}</span>
    <Icon name="download" class="size-5 shrink-0" /><span class="sr-only">Скачать</span>
  </a>
{:else}
<button class="flex max-w-full items-center gap-2 rounded-lg bg-neutral-800 px-3 py-2 text-left text-neutral-100 hover:bg-neutral-700"
  aria-label={running ? `Открыть загрузки, ${file.name}, ${percent}%` : `Скачать ${file.name}`}
  onclick={() => running ? downloads.open() : downloads.start(file)}>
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
</button>
{/if}
