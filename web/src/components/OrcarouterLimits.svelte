<script>
  import { orcarouterView } from '../orcarouter-limits.js';
  import LimitsNotice from './LimitsNotice.svelte';
  import LimitsSkeleton from './LimitsSkeleton.svelte';
  // Нормализованный ответ GET /orcarouter/limits. Ключ и адрес API сюда не попадают.
  let { limits = null, status = '', onrefresh } = $props();
  const view = $derived(orcarouterView(limits, status));
</script>

{#if view.kind === 'loading'}
  <LimitsSkeleton rows={2} />
{:else if view.kind === 'unavailable'}
  <LimitsNotice tone="empty" title={view.title} message={view.message} hint={view.updatedAt} action="Проверить снова" {onrefresh} />
{:else if view.kind === 'error'}
  <LimitsNotice message={view.message} hint={view.updatedAt} {onrefresh} />
{:else}
  <div class="flex flex-col gap-2">
    {#each view.rows as row}
      <div class="flex items-baseline justify-between gap-3 rounded-lg bg-neutral-900/60 px-3 py-2">
        <span class="min-w-0 text-sm text-neutral-400">{row.label}{#if row.hint}<span class="mt-0.5 block text-xs text-neutral-600">{row.hint}</span>{/if}</span>
        <span class="shrink-0 font-mono text-sm tabular-nums text-neutral-100">{row.value}</span>
      </div>
    {/each}
    {#if view.updatedAt}<p class="text-xs text-neutral-500">{view.updatedAt}</p>{/if}
  </div>
{/if}
