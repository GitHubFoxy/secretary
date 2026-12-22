<script>
  import Modal from './Modal.svelte';
  import Icon from './Icon.svelte';
  let {call, loadTranscript} = $props();
  let open = $state(false), refresh = $state(0);
  const transcript = $derived.by(() => {
    if (!open) return;
    refresh;
    call.revision;
    return loadTranscript(call.callId);
  });
  const seconds = $derived(Math.floor((call.durationMs ?? 0) / 1000));
  const duration = $derived(Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0'));
  function show() {
    refresh++;
    open = true;
  }
</script>

<button data-message={call.key} type="button" disabled={call.hasTurns === false} class="mx-auto flex max-w-full items-center gap-2 rounded-full border border-neutral-800 bg-neutral-900 px-4 py-3 text-sm text-neutral-200 hover:bg-neutral-800" aria-haspopup="dialog" onclick={show}>
  <span class="text-white"><Icon name="phone" /></span>
  <span class="tabular-nums">Голосовой звонок · {call.interrupted ? 'прерван' : call.durationMs == null ? 'идёт' : duration}</span>
  {#if call.hasTurns !== false}<span class="-rotate-90 text-neutral-400"><Icon name="chevron" /></span>{/if}
</button>
<Modal {open} title="Расшифровка звонка" onrefresh={show} onclose={() => open = false}>
  {#await transcript}
    <p role="status">Загружаю расшифровку…</p>
  {:then result}
    <div class="flex flex-col gap-3">
      {#each result.messages as line}
        {@const user = line.role === 'user'}
        <p class="max-w-[85%] whitespace-pre-wrap rounded-2xl px-3.5 py-2 text-sm leading-relaxed [overflow-wrap:anywhere] {user
          ? 'self-end rounded-br-sm bg-neutral-700 text-white'
          : 'self-start rounded-bl-sm bg-neutral-800 text-neutral-100'}"><span class="sr-only">{user ? 'Вы' : 'Secretary'}: </span>{line.text}</p>
      {:else}
        <p class="text-sm text-neutral-400">Распознанных реплик пока нет.</p>
      {/each}
    </div>
  {:catch}
    <p role="alert">Не удалось загрузить расшифровку.</p>
    <button class="btn mt-3" onclick={show}>Повторить</button>
  {/await}
</Modal>
