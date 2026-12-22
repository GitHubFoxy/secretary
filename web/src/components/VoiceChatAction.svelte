<script module>
  export function chatText(transcript) {
    return transcript.trim().match(/^(?:передай\s+)?в\s+чат(?:[\s,:;.!?—–-]+|$)([\s\S]*)$/iu)?.[1];
  }

  export function chatTargets(sessions) {
    const secretary = sessions.find(s => s.secretary);
    return sessions.filter(s => s.secretary || (!s.internal && !s.hidden && !s.orphaned_worker &&
      (s.parent_id === null || (secretary && s.parent_id === secretary.id))));
  }
</script>

<script>
  import { onMount } from 'svelte';

  export let action, sessions, onsend, oncancel;
  let dialog, delegate = false;
  const key = s => JSON.stringify([s.id, s.node_id, s.folder]);
  let choice = key(sessions.find(s => s.id === action.call.id) ?? action.call);
  $: targets = chatTargets(sessions);
  $: target = targets.find(s => key(s) === choice);
  onMount(() => dialog.showModal());
</script>

<dialog bind:this={dialog} aria-label="Передать в чат" oncancel={oncancel}
  class="accent-neutral-100 **:focus-visible:outline-white m-auto w-96 max-w-[94vw] rounded-2xl bg-neutral-900 p-4 text-neutral-100 backdrop:bg-black/70">
  <h2 class="mb-3 font-semibold">Передать в чат</h2>
  <select aria-label="Чат" class="w-full rounded-lg bg-neutral-800 p-2" bind:value={choice} disabled={action.sending || delegate}>
    {#each targets as s (s.id)}
      <option value={key(s)}>#{s.id} {s.name || (s.secretary ? 'Secretary' : 'Specialist')} · {s.folder}{s.node_id != null ? ' · ' + s.node_id : ''}</option>
    {/each}
  </select>
  <label class="mt-3 flex items-center gap-2"><input type="checkbox" class="size-5" bind:checked={delegate} disabled={action.sending} /> Новое поручение специалисту на Host</label>
  {#if delegate}
    <p class="text-sm text-neutral-300">Отдельная папка на Host. Результат придёт в чат Secretary без озвучки.</p>
  {:else if target}
    <p class="mt-1 break-all text-xs text-neutral-400">{target.folder}{target.node_id != null ? ' · ' + target.node_id : ''}</p>
  {:else}
    <p role="alert">Выберите доступный чат</p>
  {/if}
  <textarea aria-label="Сообщение" class="my-3 w-full rounded-lg bg-neutral-800 p-2" rows="4" bind:value={action.text} placeholder="Продолжайте диктовать или введите текст" disabled={action.sending}></textarea>
  {#if !delegate}<p class="text-sm text-neutral-300">Обычное сообщение с правами выбранного чата. Ответ без озвучки.</p>{/if}
  {#if action.error}<p role="alert">{action.error}</p>{/if}
  <div class="mt-3 flex justify-end gap-2">
    <button class="btn-ghost text-neutral-200" onclick={oncancel}>{action.sending ? 'Закрыть' : 'Отмена'}</button>
    <button class="btn" disabled={(!delegate && !target) || !action.text.trim() || action.sending}
      onclick={() => onsend(target, action.text.trim(), delegate)}>{action.sending ? 'Отправка' : delegate ? 'Поручить' : 'Отправить'}</button>
  </div>
</dialog>
