<script>
  // Общий вид ошибки и пустого состояния для карточек лимитов.
  let { tone = 'error', title = '', message = '', hint = '', action = 'Повторить', onrefresh } = $props();
  const error = $derived(tone === 'error');
</script>

<div class="flex flex-col gap-2 rounded-lg border px-3 py-3 {error ? 'border-red-900/60 bg-red-950/20' : 'border-neutral-800 bg-neutral-900/40'}" role={error ? 'alert' : 'status'}>
  {#if title}<p class="break-words text-sm {error ? 'text-red-300' : 'text-neutral-200'}">{title}</p>{/if}
  {#if message}<p class="break-words text-sm {error ? 'text-red-300' : 'text-neutral-400'}">{message}</p>{/if}
  {#if hint}<p class="break-words text-xs text-neutral-500">{hint}</p>{/if}
  {#if onrefresh}
    <button type="button" class="btn-ghost self-start" onclick={onrefresh}>{action}</button>
  {/if}
</div>
