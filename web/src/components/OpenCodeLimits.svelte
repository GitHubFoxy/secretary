<script>
  import { barClass, countdown, resetText, watchLimits } from '../limit-clock.js';
  import LimitsNotice from './LimitsNotice.svelte';
  import LimitsSkeleton from './LimitsSkeleton.svelte';
  import { opencodeWindows } from '../opencode-limits.js';
  // Окна Go: rolling — 5 часов, weekly — неделя, monthly — месяц. Формат — из GET /opencode/limits.
  let { limits = null, status = '', onrefresh } = $props();

  const names = { rolling: '5 часов', weekly: 'Неделя', monthly: 'Месяц' };
  const left = window => Math.max(0, 100 - (window.effectivePercent ?? window.percent));

  let now = $state(Date.now());
  const windows = $derived(opencodeWindows(limits?.windows ?? [], now));

  $effect(() => watchLimits(timestamp => {
    now = timestamp;
    return windows.some(w => w.resetsAt && new Date(w.resetsAt).getTime() <= now);
  }, () => onrefresh?.()));
</script>

{#if !limits && !status}
  <LimitsSkeleton rows={3} />
{:else if !limits}
  <LimitsNotice message={status} {onrefresh} />
{:else if !windows.length}
  <LimitsNotice tone="empty" message="OpenCode не вернул окна лимитов" {onrefresh} />
{:else}
  <div class="flex flex-col gap-4">
    {#each windows as window}
      <div class="flex min-w-0 flex-col gap-2">
        <div class="flex items-baseline justify-between gap-3">
          <span class="min-w-0 text-sm text-neutral-300 [overflow-wrap:anywhere]">{names[window.id] ?? window.id}</span>
          <span class="shrink-0 inline-flex items-baseline gap-1 text-neutral-400"><span class="font-mono text-lg font-semibold tabular-nums text-neutral-100">{left(window)}%</span> доступно</span>
        </div>
        {#if window.blockedBy || window.limited || window.waitingForRefresh}
          <p class="text-xs text-red-400">Лимит исчерпан</p>
        {/if}
        <div class="h-1.5 overflow-hidden rounded-full bg-neutral-800" role="meter" aria-label="Осталось" aria-valuemin="0" aria-valuemax="100" aria-valuenow={left(window)}>
          <div class="h-full rounded-full {barClass(window.percent)}" style:width="{left(window)}%"></div>
        </div>
        {#if window.blockedBy ? window.effectiveResetsAt : window.waitingForRefresh ? null : window.resetsAt}
          {@const resetAt = window.blockedBy ? window.effectiveResetsAt : window.resetsAt}
          <p class="text-xs text-neutral-500">До сброса: <span class="font-mono tabular-nums text-neutral-300">{countdown(new Date(resetAt).getTime(), now)}</span> · {resetText(new Date(resetAt).getTime())}</p>
        {/if}
      </div>
    {/each}
  </div>
{/if}
