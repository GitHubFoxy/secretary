<script>
  import LimitsNotice from './LimitsNotice.svelte';
  import LimitsSkeleton from './LimitsSkeleton.svelte';
  import { opencodeWindows } from '../opencode-limits.js';
  // Окна Go: rolling — 5 часов, weekly — неделя, monthly — месяц. Формат — из GET /opencode/limits.
  let { limits = null, status = '', onrefresh } = $props();

  const names = { rolling: '5 часов', weekly: 'Неделя', monthly: 'Месяц' };
  const left = window => Math.max(0, 100 - (window.effectivePercent ?? window.percent));
  const barClass = percent => percent >= 100 ? 'bg-red-500' : percent >= 80 ? 'bg-amber-500' : 'bg-emerald-500';
  const resetText = iso => new Date(iso).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });

  const minute = 60_000;
  let now = $state(Date.now());
  const windows = $derived(opencodeWindows(limits?.windows ?? [], now));
  let lastRefresh = 0;

  const countdown = iso => {
    const remaining = Math.max(0, new Date(iso).getTime() - now);
    const parts = [[Math.floor(remaining / (24 * 60 * minute)), 'д'], [Math.floor(remaining / (60 * minute)) % 24, 'ч'], [Math.floor(remaining / minute) % 60, 'м']];
    const first = parts.findIndex(([n]) => n > 0);
    if (first < 0) return remaining > 0 ? '<1м' : 'сейчас';
    return parts.slice(first, first + 2).filter(([n]) => n > 0).map(([n, u]) => `${n}${u}`).join(' ');
  };

  $effect(() => {
    const timer = setInterval(() => {
      now = Date.now();
      const passed = windows.some(w => w.resetsAt && new Date(w.resetsAt).getTime() <= now);
      if (passed && now - lastRefresh >= minute) {
        lastRefresh = now;
        onrefresh?.();
      }
    }, minute);
    return () => clearInterval(timer);
  });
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
          <span class="min-w-0 text-sm text-neutral-300 [overflow-wrap:anywhere]">{names[window.id] ?? window.id}{#if window.blockedBy}<span class="text-red-400"> · недоступно: {window.blockedBy.map(id => names[id]).join(', ')} (фактически {Math.max(0, 100 - window.percent)}% осталось)</span>{:else if window.limited}<span class="text-red-400"> · лимит исчерпан</span>{/if}{#if window.waitingForRefresh}<span class="text-amber-300"> · ожидает обновления</span>{/if}</span>
          <span class="shrink-0 inline-flex items-baseline gap-1 text-neutral-400"><span class="font-mono text-lg font-semibold tabular-nums text-neutral-100">{left(window)}%</span> доступно</span>
        </div>
        <div class="h-1.5 overflow-hidden rounded-full bg-neutral-800" role="meter" aria-label="Осталось" aria-valuemin="0" aria-valuemax="100" aria-valuenow={left(window)}>
          <div class="h-full rounded-full {barClass(window.percent)}" style:width="{left(window)}%"></div>
        </div>
        {#if window.blockedBy ? window.effectiveResetsAt : window.waitingForRefresh ? null : window.resetsAt}
          {@const resetAt = window.blockedBy ? window.effectiveResetsAt : window.resetsAt}
          <p class="text-xs text-neutral-500">До сброса: <span class="font-mono tabular-nums text-neutral-300">{countdown(resetAt)}</span> · {resetText(resetAt)}</p>
        {/if}
      </div>
    {/each}
  </div>
{/if}
