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

<button type="button" class="mx-auto flex max-w-full items-center gap-2 rounded-full border border-neutral-800 bg-neutral-900 px-4 py-3 text-sm text-neutral-200 hover:bg-neutral-800" onclick={show}>
  <span class="text-emerald-400"><Icon name="phone" /></span>
  <span class="tabular-nums">Голосовой звонок · {call.interrupted ? 'прерван' : call.durationMs == null ? 'идёт' : duration}</span>
  <span class="-rotate-90 text-neutral-400"><Icon name="chevron" /></span>
</button>
<Modal {open} title="Расшифровка звонка" onrefresh={show} onclose={() => open = false}>
  {#await transcript}
    <p role="status">Загружаю расшифровку…</p>
  {:then result}
    <div class="space-y-4">
      {#each result.messages as line}
        <section>
          <h3 class="mb-1 text-xs font-medium {line.role === 'user' ? 'text-violet-300' : 'text-emerald-300'}">{line.role === 'user' ? 'Вы' : 'Secretary'}</h3>
          <p class="whitespace-pre-wrap text-sm leading-relaxed [overflow-wrap:anywhere]">{line.text}</p>
        </section>
      {:else}
        <p class="text-sm text-neutral-400">Распознанных реплик пока нет.</p>
      {/each}
    </div>
  {:catch}
    <p role="alert">Не удалось загрузить расшифровку.</p>
    <button class="btn mt-3" onclick={show}>Повторить</button>
  {/await}
</Modal>
