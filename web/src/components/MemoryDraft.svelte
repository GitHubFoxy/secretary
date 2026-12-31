<script>
  import { onMount, untrack } from 'svelte';

  let { initial, request, close, preview, pendingCard } = $props();
  let dialog;
  let text = $state(untrack(() => initial));
  let busy = $state(false);
  let error = $state('');
  const fact = $derived(text.trim());
  const length = $derived([...fact].length);
  const invalid = $derived(length > 300 ? 'Сократите запись до 300 символов.' :
    /[\r\n]/.test(fact) ? 'Оставьте один факт в одной строке.' : '');

  onMount(() => {
    dialog.showModal();
    return () => dialog.close();
  });

  async function check() {
    if (busy || !fact || invalid) return;
    // A keyed dialog can be replaced while its WebSocket request is pending.
    const accept = preview;
    busy = true;
    error = '';
    try {
      const {card} = await request({type:'ownerMemoryPreview', text:fact});
      if (card?.type !== 'ownerMemory' || card.callId || (card.token && !card.value)) throw Error();
      if (accept(card, fact) === false) error = 'Предпросмотр устарел. Повторите проверку.';
    } catch {
      error = 'Не удалось получить предпросмотр. Проверьте подключение и повторите.';
    } finally {
      busy = false;
    }
  }
</script>

<dialog bind:this={dialog} aria-labelledby="memory-title" oncancel={close}
  class="m-auto w-[min(92vw,30rem)] rounded-2xl border border-neutral-700 bg-neutral-900 p-5 text-sm text-neutral-100 shadow-xl backdrop:bg-black/60">
  <header class="mb-2 flex items-center justify-between">
    <h2 id="memory-title" class="text-base font-semibold text-emerald-300">Личная память</h2>
    <button class="icon-btn text-xl" aria-label="Закрыть" onclick={close}>×</button>
  </header>
  <label for="memory-fact">Что запомнить?</label>
  <textarea id="memory-fact" rows="4" bind:value={text} disabled={busy} autocomplete="off" spellcheck="false"
    placeholder="Например, не назначать встречи до 10 утра"
    class="mt-2 w-full resize-y rounded-xl border border-neutral-600 bg-neutral-950 p-3 text-base focus:border-emerald-400"></textarea>
  <div class="mt-1 flex justify-between gap-3 text-xs text-neutral-400">
    <p>Оставьте один факт или запрет без секретов. Текст не попадёт в чат.</p>
    <span class="tabular-nums">{length}/300</span>
  </div>
  {#if invalid || error}<p role="alert" class="mt-2 text-amber-200">{invalid || error}</p>{/if}
  {#if pendingCard}<p role="status" class="mt-2 text-amber-200">Пришла новая карточка. Отмените редактирование, чтобы открыть её.</p>{/if}
  <p class="mt-3 text-neutral-300">Сначала проверьте карточку. Запись появится только после подтверждения.</p>
  <div class="mt-4 flex flex-wrap justify-end gap-2">
    <button class="btn-ghost min-h-11" onclick={close}>Отмена</button>
    <button class="btn min-h-11" disabled={busy || !fact || !!invalid} onclick={check}>{busy ? 'Проверяю…' : 'Предпросмотр'}</button>
  </div>
</dialog>
