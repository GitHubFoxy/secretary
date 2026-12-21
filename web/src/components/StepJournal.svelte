<script module>
  const clock = new Intl.DateTimeFormat('ru-RU', { timeStyle: 'medium' });
  const statuses = {
    running: 'В работе',
    ok: 'Готово',
    failed: 'Ошибка',
    cancelled: 'Отменено',
    unknown: 'Результат неизвестен',
  };
</script>

<script>
  let { message: m } = $props();
  let open = $state(false);
  let title = $derived(m.cancelled ? 'Ход прерван' : m.live ? 'В работе' : 'Ход завершён');
</script>

<div class="min-w-0 max-w-full text-sm text-neutral-400">
  <button
    type="button"
    class="inline-flex max-w-full cursor-pointer items-center gap-2 rounded-xl border border-neutral-800 px-3 py-2 text-left hover:text-neutral-200 focus-visible:outline-2 focus-visible:outline-sky-400"
    aria-expanded={open}
    onclick={() => open = !open}
  >
    <span aria-hidden="true">{open ? '▾' : '▸'}</span>
    <span>
      {title} · {m.steps.length}
      {#if m.failed}<span class="text-red-400"> · Есть ошибки</span>{/if}
    </span>
  </button>

  {#if open}
    <ol class="mt-1 divide-y divide-neutral-800" aria-label="Шаги">
      {#each m.steps as step}
        <li class="py-1.5">
          <div class="wrap-anywhere text-neutral-200">{step.label}</div>
          <div class="flex flex-wrap items-baseline gap-x-2 text-xs tabular-nums">
            <span class:text-red-400={step.status === 'failed'} class:text-sky-400={step.status === 'running'}>
              {statuses[step.status]}
            </span>
            {#if step.tool}<span class="wrap-anywhere">{step.tool}</span>{/if}
            {#if step.time != null}<time>{clock.format(step.time)}</time>{/if}
            {#if step.durationMs != null}
              <span>{step.durationMs < 1000 ? step.durationMs + ' мс' : (step.durationMs / 1000).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' с'}</span>
            {/if}
            {#if step.exitCode != null}<span>Код выхода {step.exitCode}</span>{/if}
          </div>
        </li>
      {/each}
    </ol>
  {/if}
</div>
