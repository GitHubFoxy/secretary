<script>
  import { getContext, onMount } from 'svelte';
  import { fileUrl } from '../attachment.js';
  import { renderDocument } from '../markdown.js';
  import DownloadCard from './DownloadCard.svelte';
  import Icon from './Icon.svelte';
  let { file, onclose } = $props();
  const hostFetch = getContext('hostFetch');
  let dialog, html = $state(null), error = $state('');
  const limit = 3 * 1024 * 1024;

  async function load(signal) {
    if (file.size > limit) {
      error = 'Для просмотра файлов больше 3 МБ скачайте оригинал.';
      return;
    }
    try {
      const response = await hostFetch(fileUrl(file), { signal, mode:'same-origin', redirect:'error' });
      if (!response.ok || response.headers.get('Content-Type')?.startsWith('text/html')) throw new Error();
      html = renderDocument(await response.text());
    } catch {
      if (!signal.aborted) error = 'Не удалось открыть документ. Можно скачать оригинал.';
    }
  }

  onMount(() => {
    dialog.showModal();
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  });
</script>

<dialog bind:this={dialog} {onclose} aria-label={file.name}
  class="m-auto h-dvh max-h-full w-full max-w-3xl bg-neutral-950 text-neutral-100 backdrop:bg-black/70 sm:max-h-[90dvh] sm:rounded-2xl sm:border sm:border-neutral-800">
  <header class="sticky top-0 flex items-center gap-2 border-b border-neutral-800 bg-neutral-950 px-4 py-2">
    <strong class="flex-1 truncate text-sm">{file.name}</strong>
    <DownloadCard {file} compact />
    <button class="icon-btn" aria-label="Закрыть" onclick={() => dialog.close()}><Icon name="close" /></button>
  </header>
  <article class="md mx-auto max-w-prose px-5 py-7 text-base leading-7 [overflow-wrap:anywhere] sm:px-8">
    {#if error}<p role="alert">{error}</p>
    {:else if html === null}<p role="status">Загрузка…</p>
    {:else if !html.trim()}Документ пуст
    {:else}{@html html}{/if}
  </article>
</dialog>

<style>
  article :global(pre) { overflow-x: auto; padding: 1rem; border-radius: .75rem; background: var(--color-neutral-900); }
  article :global(h1) { font-size: 1.65rem; line-height: 1.25; }
</style>
