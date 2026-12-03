<script>
  import { blockedBySpentWeek } from '../codex-limits.js';
  import LimitsNotice from './LimitsNotice.svelte';
  import LimitsSkeleton from './LimitsSkeleton.svelte';
  // Окна лимитов приходят в минутах: 300 — пять часов, 10080 — неделя.
  let { limits = null, status = '', onrefresh, resetCount, resetting, retryReset, resetStatus, onreset } = $props();
  const countKnown = $derived(Number.isSafeInteger(resetCount) && resetCount >= 0);

  const windowName = minutes => {
    if (!minutes) return 'Окно';
    if (minutes % 10080 === 0) return minutes === 10080 ? 'Неделя' : `${minutes / 10080} нед.`;
    if (minutes % 1440 === 0) return `${minutes / 1440} дн.`;
    if (minutes % 60 === 0) return `${minutes / 60} ч`;
    return `${minutes} мин`;
  };
  const resetText = seconds => new Date(seconds * 1000).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
  const left = window => Math.max(0, 100 - window.usedPercent);
  const barClass = percent => percent >= 100 ? 'bg-red-500' : percent >= 80 ? 'bg-amber-500' : 'bg-emerald-500';

  const minute = 60_000;
  let now = $state(Date.now());
  let lastRefresh = 0;

  const countdown = seconds => {
    const remaining = Math.max(0, seconds * 1000 - now);
    const parts = [[Math.floor(remaining / (24 * 60 * minute)), 'д'], [Math.floor(remaining / (60 * minute)) % 24, 'ч'], [Math.floor(remaining / minute) % 60, 'м']];
    // Как в T3 Code: начинаем с крупнейшей ненулевой единицы. Берём две, чтобы отсчёт был виден поминутно.
    const first = parts.findIndex(([n]) => n > 0);
    if (first < 0) return remaining > 0 ? '<1м' : 'сейчас';
    return parts.slice(first, first + 2).filter(([n]) => n > 0).map(([n, u]) => `${n}${u}`).join(' ');
  };

  const snapshots = $derived.by(() => {
    if (!limits) return [];
    const byId = Object.values(limits.rateLimitsByLimitId ?? {}).filter(Boolean);
    return byId.length ? byId : [limits.rateLimits].filter(Boolean);
  });

  $effect(() => {
    const timer = setInterval(() => {
      now = Date.now();
      const passed = snapshots.some(s => [s.primary, s.secondary].some(w => w?.resetsAt && w.resetsAt * 1000 <= now));
      if (passed && now - lastRefresh >= minute) {
        lastRefresh = now;
        onrefresh?.();
      }
    }, minute);
    return () => clearInterval(timer);
  });
</script>

{#if !limits && !status}
  <LimitsSkeleton rows={2} />
{:else if !limits}
  <LimitsNotice message={status} {onrefresh} />
{:else if !snapshots.length}
  <LimitsNotice tone="empty" message="Codex не вернул окна лимитов" {onrefresh} />
{:else}
  <div class="flex flex-col gap-4">
    {#each snapshots as snapshot}
      <section class="flex min-w-0 flex-col gap-3">
        {#if snapshot.limitName || snapshot.limitId || snapshot.planType || snapshot.rateLimitReachedType}
          <div class="flex items-baseline justify-between gap-3">
            {#if snapshot.limitName || snapshot.limitId}<h4 class="truncate text-[13px] font-medium text-neutral-300">{snapshot.limitName || snapshot.limitId}</h4>{/if}
            <div class="ml-auto flex shrink-0 items-center gap-2">
              {#if snapshot.planType}<span class="rounded bg-neutral-800 px-1.5 py-0.5 font-mono text-[11px] text-neutral-400">{snapshot.planType}</span>{/if}
              {#if snapshot.rateLimitReachedType}<span class="text-[11px] font-medium text-red-400">Лимит исчерпан</span>{/if}
            </div>
          </div>
        {/if}
        {#each blockedBySpentWeek(snapshot, now) as window}
          <div class="flex min-w-0 flex-col gap-2">
            <div class="flex items-baseline justify-between gap-3">
              <span class="truncate text-sm text-neutral-300">{windowName(window.windowDurationMins)}</span>
              <span class="shrink-0 inline-flex items-baseline gap-1 text-neutral-400"><span class="font-mono text-lg font-semibold tabular-nums text-neutral-100">{left(window)}%</span> осталось</span>
            </div>
            <div class="h-1.5 overflow-hidden rounded-full bg-neutral-800" role="meter" aria-label="Осталось" aria-valuemin="0" aria-valuemax="100" aria-valuenow={left(window)}>
              <div class="h-full rounded-full {barClass(window.usedPercent)}" style:width="{left(window)}%"></div>
            </div>
            {#if window.resetsAt}
              <p class="text-xs text-neutral-500">До автоматического обновления: <span class="font-mono tabular-nums text-neutral-300">{countdown(window.resetsAt)}</span> · {resetText(window.resetsAt)}</p>
            {/if}
          </div>
        {/each}
      </section>
    {/each}
  </div>
{/if}

{#if limits || resetting || retryReset || resetStatus}
  <div class="flex flex-wrap items-center justify-between gap-2 border-t border-neutral-800 pt-3">
    <span class="text-sm text-neutral-300">Ручные сбросы: {countKnown ? resetCount : 'нет данных'}</span>
    {#if (countKnown && resetCount > 0) || retryReset || resetting}
      <button type="button" class="btn-ghost" onclick={onreset} disabled={resetting}>
        {resetting ? 'Выполняется…' : retryReset ? 'Повторить запрос' : 'Потратить сброс'}
      </button>
    {/if}
    {#if resetStatus}<p role="status" class="w-full text-xs text-neutral-400">{resetStatus}</p>{/if}
  </div>
{/if}
