<script>
  import { onMount } from 'svelte';
  import { retryCaption } from '../retry.js';
  import Receipt from './Receipt.svelte';
  import Icon from './Icon.svelte';

  let { offer, items, queueErrors = new Map(), connected, keyboard, canCancel, offline, oncancelQueued, onsendQueued } = $props();
  let open = $state(true);
  const individualCaptions = $derived(!!offer || items.some(item => item.mode || item.launchRetry));
  let now = $state(Date.now());
  onMount(() => {
    const timer = setInterval(() => now = Date.now(), 1000);
    return () => clearInterval(timer);
  });
  let expanded = $state(null);
</script>

<section aria-label="Очередь сообщений" class="mx-auto max-w-3xl px-2">
  <div class="overflow-hidden rounded-2xl border border-white/10 bg-neutral-900 text-sm shadow-lg">
    <button type="button" class="flex min-h-11 w-full items-center gap-2 px-3 text-left hover:bg-white/5" aria-expanded={open} onclick={() => open = !open}>
      <span class="font-medium">Очередь</span>
      <span class="rounded-full bg-white/10 px-2 text-xs leading-5 tabular-nums" aria-live="polite">{items.length}</span>
      <span class="min-w-0 flex-1 truncate text-xs text-neutral-400">{!connected ? 'Нет связи' : open ? offline ? 'В очереди на Host' : individualCaptions ? '' : items[0].caption : items[0].text || 'Вложение'}</span>
      <Icon name="chevron" class="size-4 shrink-0 {open ? '' : 'rotate-180'}" />
    </button>
    {#if open}
      <ol class="overflow-y-auto overscroll-contain border-t border-white/10 divide-y divide-white/10" style:max-height="clamp(72px, calc((100dvh - {keyboard}px) * 0.26), 240px)">
        {#each items as item, i (item.key)}
          {@const full = expanded === item.key}
          <li class="flex items-start gap-2 py-1 pl-3 pr-2">
            <span class="pt-3 text-xs tabular-nums text-neutral-400">{i + 1}.</span>
            <div class="min-w-0 flex-1">
              <button type="button" class="block min-h-11 w-full text-left hover:text-white" title={full ? 'Свернуть сообщение' : 'Показать полностью'} aria-expanded={full} onclick={() => expanded = full ? null : item.key}>
                <span class="[overflow-wrap:anywhere] {full ? 'block whitespace-pre-wrap' : 'line-clamp-2'}">{item.text || 'Вложение'}</span>
                {#if item.images.length}
                  <span class="block break-all text-xs text-neutral-400">{full ? item.images.map(file => file.name || 'Медиа').join(' · ') : 'Вложений: ' + item.images.length}</span>
                {/if}
              </button>
              {#if item.acknowledged}<Receipt message={item} />{/if}
              {#if individualCaptions || item.caption !== items[0].caption}<span class="text-xs text-neutral-400">{offer?.queueId === item.id ? 'См. поручение в чате' : item.launchRetry ? retryCaption(item.launchRetry, now) : item.caption}</span>{/if}
              {#if queueErrors.get(item.id)}
                <p role="alert" class="text-xs text-red-400 [overflow-wrap:anywhere]">{queueErrors.get(item.id).message}</p>
              {/if}
            </div>
            <div class="flex shrink-0 flex-col sm:flex-row">
            {#if (canCancel || item.cancellable) && !item.delivering && offer?.queueId !== item.id}
              <button type="button" class="min-h-11 shrink-0 rounded-xl px-2 text-sm text-amber-200 disabled:opacity-40" disabled={!connected} onclick={() => oncancelQueued(item.id)}>Отменить</button>
            {/if}
            {#if !offline && !offer && item.sendNow && !(item.launchRetry?.retryAt > now)}
              <button type="button" class="min-h-11 w-24 shrink-0 rounded-xl bg-white/5 px-2 text-xs font-medium text-neutral-100 hover:bg-white/10 disabled:opacity-40 sm:w-auto sm:px-3" disabled={!connected} onclick={() => onsendQueued(item.id)}>{item.retry ? 'Повторить отправку' : 'Отправить сейчас'}</button>
            {/if}
            </div>
          </li>
        {/each}
      </ol>
    {/if}
  </div>
</section>
