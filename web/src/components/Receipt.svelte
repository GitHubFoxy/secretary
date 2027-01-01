<script>
  import { receipt } from '../receipts.js';
  import NotificationDiagnostics from './NotificationDiagnostics.svelte';
  let { message, loadDiagnostics, onmemory } = $props();
  let expanded = $state(false);
  const status = $derived(receipt(message));
  const exact = $derived(status.at == null ? '' : new Date(status.at).toLocaleString('ru-RU'));
</script>

{#snippet menu()}
  {#if onmemory}
    <button type="button" class="min-h-8 min-w-10 rounded-lg text-neutral-400 hover:bg-white/10"
      aria-label="Меню сообщения" aria-expanded={expanded} onclick={() => expanded = !expanded}>•••</button>
  {/if}
{/snippet}

<div class="flex w-fit items-center">
  {#if status.outgoing}{@render menu()}{/if}
  <button type="button" class="inline-flex min-h-8 min-w-14 cursor-pointer items-center justify-center gap-0.5 rounded-md px-1 text-[10px] tabular-nums text-neutral-400 hover:bg-white/10"
    aria-expanded={expanded} aria-label={[status.label, exact].filter(Boolean).join(' · ')} onclick={() => expanded = !expanded}>
    {#if status.time != null}
      <time datetime={new Date(status.time).toISOString()}>{new Date(status.time).toLocaleTimeString('ru-RU', {hour:'2-digit', minute:'2-digit'})}</time>
    {/if}
    <svg aria-hidden="true" width="14" height="11" viewBox="0 0 20 14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" class:text-sky-400={status.confirmed}>
      {#if status.confirmed}
        <path d="M1 7l4 4 8-9M9 10l1 1 8-9" />
      {:else}
        <path d="M4 7l4 4 8-9" />
      {/if}
    </svg>
  </button>
  {#if !status.outgoing}{@render menu()}{/if}
</div>
{#if expanded}
  <div class="w-fit max-w-full rounded-xl border border-neutral-800 bg-neutral-900 px-3 py-2 text-xs leading-5 text-neutral-300">
    {#if onmemory}
      <button type="button" class="min-h-11 w-full text-left text-sm font-medium text-emerald-300"
        onclick={() => { expanded = false; onmemory(); }}>В память…</button>
    {/if}
    {#if status.savedAt != null}
      <div>Сохранено на Host · {new Date(status.savedAt).toLocaleString('ru-RU')}</div>
    {/if}
    <div>{status.savedAt != null && !status.confirmed ? 'Принятие агентом не подтверждено' : status.label}</div>
    <div class="text-neutral-400">
      {#if exact}{exact}{:else if status.savedAt == null}Точное время статуса неизвестно{/if}
      {#if message.cursor}{exact || status.savedAt == null ? ' · ' : ''}#{message.cursor}{/if}
    </div>
    {#if loadDiagnostics && message.cursor}
      {#key loadDiagnostics}
        <NotificationDiagnostics load={loadDiagnostics} cursor={message.cursor} />
      {/key}
    {/if}
  </div>
{/if}
