<script>
  import { failureLabels } from '../clean-feed.js';

  let { failures, messages, ondismiss } = $props();
  let expanded = $state(false);
  const labels = $derived(failureLabels(messages));
</script>

<section aria-label="Ошибки ответов" class="shrink-0 border-b border-red-900/50 bg-red-950/30 text-sm text-red-200">
  <div class="mx-auto flex max-w-3xl items-center">
    <button type="button" class="flex min-h-11 min-w-0 flex-1 items-center gap-2 pl-3 text-left"
      aria-expanded={expanded} onclick={() => expanded = !expanded}>
      <span role="status" aria-atomic="true" class="flex min-w-0 flex-1 items-center gap-2">
        <span class="shrink-0 rounded-full bg-red-900 px-2 font-semibold tabular-nums"><span class="sr-only">Ошибок: </span>{failures.length}</span>
        <span class="truncate">{expanded ? 'Ошибки ответов' : failures[0].text}</span>
      </span>
      <span class="text-xs underline">{expanded ? 'Свернуть' : 'Подробнее'}</span>
    </button>
    <button type="button" aria-label="Закрыть все ошибки" class="min-h-11 min-w-11 text-xl"
      onclick={() => ondismiss(failures)}>×</button>
  </div>
  {#if expanded}
    <ol class="mx-auto max-h-[32dvh] max-w-3xl overflow-y-auto overscroll-contain">
      {#each failures as failure, i (failure.cursor)}
        {@const requests = failure.clientMessageIds.map(id => labels.get(id)).filter(Boolean)}
        <li class="flex items-start border-t border-red-900/50 pl-3">
          <div class="min-w-0 flex-1 py-2 [overflow-wrap:anywhere]">
            <p class="text-xs text-neutral-300">№{failures.length - i} · {requests.join(' · ') || 'Запрос без подписи'}</p>
            <p>{failure.text}</p>
          </div>
          <button type="button" aria-label="Закрыть ошибку №{failures.length - i}" class="min-h-11 min-w-11 text-xl"
            onclick={() => ondismiss([failure])}>×</button>
        </li>
      {/each}
    </ol>
  {/if}
</section>
