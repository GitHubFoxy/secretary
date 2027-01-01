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
  export let action, sessions, onsend, oncancel, dictationOnly = false;
  let delegate = false;
  const key = s => JSON.stringify([s.id, s.node_id, s.folder]);
  let choice = key(sessions.find(s => s.id === action.call.id) ?? action.call);
  $: targets = dictationOnly ? sessions : chatTargets(sessions);
  $: target = targets.find(s => key(s) === choice);
</script>

<section aria-label="Передать в чат" class="grid w-[min(86vw,350px)] min-w-0 gap-2 rounded-2xl bg-neutral-800 p-3 text-left text-sm text-neutral-100">
  <h2 class="font-medium">Передать в чат</h2>
  <select aria-label="Чат" class="min-w-0 w-full rounded-lg bg-neutral-950 p-2" bind:value={choice} disabled={action.sending || delegate}>
    {#each targets as s (s.id)}
      <option value={key(s)}>#{s.id} {s.name || (s.secretary ? 'Secretary' : 'Specialist')}{s.folder ? ' · ' + s.folder : ''}{s.node_id != null ? ' · ' + s.node_id : ''}</option>
    {/each}
  </select>

  {#if !dictationOnly}
  <label class="flex items-center gap-2 text-xs"><input type="checkbox" class="size-5 shrink-0" bind:checked={delegate} disabled={action.sending} /> Новое поручение специалисту на Host</label>
  {/if}
  {#if delegate}
    <p class="text-xs text-neutral-300">Отдельная папка на Host. Результат придёт в чат Secretary без озвучки.</p>
  {:else if target}
    <p class="break-all text-xs text-neutral-400">{target.folder ?? ''}{target.node_id != null ? ' · ' + target.node_id : ''}</p>
  {:else}
    <p role="alert">Выберите доступный чат</p>
  {/if}
  <textarea aria-label="Сообщение" class="min-w-0 w-full rounded-lg bg-neutral-950 p-2" rows="2" maxlength={dictationOnly ? 4000 : undefined} bind:value={action.text} placeholder="Продолжайте диктовать или введите текст" disabled={action.sending}></textarea>
  {#if target?.live}<p class="text-xs">Сообщение дополнит текущее поручение.</p>
  {:else if !delegate}<p class="text-xs text-neutral-300">Обычное сообщение с правами выбранного чата. Ответ без озвучки.</p>{/if}
  {#if action.error}<p role="alert">{action.error}</p>{/if}
  <div class="flex justify-end gap-2">
    <button class="btn-ghost text-neutral-200" onclick={oncancel}>{action.sending ? 'Закрыть' : 'Отмена'}</button>
    <button class="btn" disabled={(!delegate && !target) || !action.text.trim() || action.sending}
      onclick={() => onsend(target, action.text.trim(), delegate)}>{action.sending ? 'Отправка' : delegate ? 'Поручить' : 'Отправить'}</button>
  </div>
</section>
