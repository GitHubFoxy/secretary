<script>
  import Markdown from './Markdown.svelte';
  import { getContext, tick } from 'svelte';

  let { message, session, onselect } = $props();
  const reportState = getContext('reportState');
  let expanded = $derived(reportState().get(message.key) ?? false);
  function toggleExpanded() {
    expanded = !expanded;
    reportState().set(message.key, expanded);
  }
  let preview = $state();
  let card = $state();

  $effect(() => {
    if (!preview) return;
    void message.text;
    const isExpanded = expanded;
    const element = preview;
    let active = true;
    const measure = () => {
      if (!active) return;
      const bounds = element.getBoundingClientRect();
      element.querySelectorAll('a').forEach(link => {
        const visible = isExpanded || [...link.getClientRects()].some(rect =>
          rect.bottom > bounds.top && rect.top < bounds.bottom && rect.right > bounds.left && rect.left < bounds.right);
        if (visible) {
          link.removeAttribute('tabindex');
          link.removeAttribute('aria-hidden');
        } else {
          link.setAttribute('tabindex', '-1');
          link.setAttribute('aria-hidden', 'true');
        }
      });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    tick().then(measure);
    return () => { active = false; observer.disconnect(); };
  });

  function toggle(event) {
    if (event.target.closest('a, button')) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && (card.contains(selection.anchorNode) || card.contains(selection.focusNode))) return;
    toggleExpanded();
  }
</script>

<div bind:this={card} class="max-w-[85%] min-w-0 cursor-pointer rounded-2xl bg-neutral-900 px-4 py-3 text-sm"
  role="presentation" onclick={toggle}>
  <div class="mb-2 flex flex-wrap gap-x-2 text-neutral-400">
    {#if session}
      <button class="cursor-pointer text-neutral-200 underline" onclick={() => onselect(message.report.id)}>{session.name || `Сессия #${message.report.id}`}</button>
    {:else}
      <span>Сессия #{message.report.id}</span>
    {/if}
    <span>{message.report.harness}</span><span class="break-all">{message.report.folder}</span>
    <button class="sr-only focus:not-sr-only focus:cursor-pointer focus:text-neutral-200 focus:underline" aria-expanded={expanded} onclick={toggleExpanded}>{expanded ? 'Свернуть отчёт' : 'Развернуть отчёт'}</button>
  </div>
  {#if message.caption}<div role="status" class="mb-1 text-xs text-neutral-400">{message.caption}</div>{/if}
  <div class="relative min-w-0">
    <div bind:this={preview} class:compact={!expanded}><Markdown text={message.text} /></div>
  </div>
</div>

<style>
  /* В превью все элементы Markdown участвуют в одном потоке строк. */
  .compact :global(.md) {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 5;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  .compact :global(.md *) {
    display: inline;
    margin: 0;
    padding: 0;
    border: 0;
    font-size: inherit;
    line-height: inherit;
    white-space: normal;
    vertical-align: baseline;
  }
  .compact :global(.md button) { display: none; }
  .compact :global(.md li)::before { content: '• '; }
  .compact :global(.md :is(p, li, tr, pre, h1, h2, h3, h4, h5, h6):not(:last-child))::after {
    content: '\A';
    white-space: pre;
  }
  .compact :global(.md :is(td, th):not(:last-child))::after { content: ' · '; }
</style>
