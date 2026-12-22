<script>
  import { onMount, untrack } from 'svelte';

  let { proposal: source, ondecide } = $props();
  const proposal = untrack(() => source);
  const actions = {
    start: 'Создать задачу',
    followup: 'Дополнить задачу',
    cancel: 'Остановить задачу',
    status: 'Узнать статус задачи',
    secretary: 'Отправить в чат',
    report: 'Обсудить последний отчёт',
    context: 'Передать недавний контекст чата',
  };
  const threads = (proposal.threads ?? []).filter(item => item.id !== 1);
  let thread = $state(1);
  let dialog;
  let action = $state(!proposal.tasks.length && ['followup','cancel','status'].includes(proposal.action) ? '' : proposal.action);
  let text = $state(proposal.text);
  let task = $state(proposal.tasks.find(t => t.id === proposal.task)?.id);
  const needsTask = value => ['followup', 'cancel', 'status'].includes(value);
  const needsText = $derived(['start', 'followup', 'secretary'].includes(action));
  const valid = $derived(Object.hasOwn(actions, action) && (!needsText || text.trim()) &&
    (action !== 'secretary' || proposal.threads.some(t => t.id === thread)) &&
    (!needsTask(action) || proposal.tasks.some(t => t.id === task)));

  onMount(() => {
    dialog.showModal();
    return () => dialog.close();
  });

  function confirmProposal() {
    const decision = {action, task:needsTask(action) ? task : 0, text:text.trim()};
    if (action === 'secretary') decision.thread = thread;
    ondecide(proposal, decision);
  }

  function reject() {
    ondecide(proposal, {action:'reject', task:0, text:''});
  }
</script>

<dialog bind:this={dialog} aria-labelledby="proposal-title" aria-describedby="proposal-sharing"
  oncancel={reject} onkeydown={event => event.stopPropagation()}
  class="accent-neutral-100 **:focus-visible:outline-white m-auto max-h-[90dvh] w-[min(24rem,92vw)] overflow-auto rounded-2xl bg-neutral-900 p-4 text-sm text-white backdrop:bg-black/60 [color-scheme:dark]">
  <h2 id="proposal-title" class="text-base font-semibold">Предложение GPT-Live</h2>
  <p id="proposal-sharing" class="mt-1 text-neutral-300">Secretary передаёт в GPT-Live данные подтверждённого запроса и его статус. Отчёты приходят без звука. Чтобы обсудить результат, спросите о нём GPT-Live.</p>
  {#if proposal.preview}
    <p class="mt-3">В GPT-Live уйдут следующие данные. При изменении текста потребуется повторное подтверждение.</p>
    <pre class="my-3 max-h-[45dvh] overflow-auto whitespace-pre-wrap break-all rounded-lg bg-black p-3 text-xs">{proposal.preview}</pre>
  {:else}
  <label>Действие
    <select bind:value={action}>
      <option disabled value="">Выберите действие</option>
      {#each Object.entries(actions) as [value, label]}
        <option {value} disabled={needsTask(value) && !proposal.tasks.length}>{label}</option>
      {/each}
    </select>
  </label>
  {#if action === 'secretary'}
    <label>Адресат
      <select bind:value={thread}>
        <option value={1}>Secretary</option>
        {#each threads as item}
          <option value={item.id}>{item.name} · {item.folder}{item.node ? ' · ' + item.node : ''}</option>
        {/each}
      </select>
    </label>
  {:else if needsTask(action)}
    <label>Задача
      <select bind:value={task}>
        <option disabled value={undefined}>Выберите задачу</option>
        {#each proposal.tasks as item}
          <option value={item.id}>#{item.id} · {item.name}</option>
        {/each}
      </select>
    </label>
  {/if}
  <div role="status" class="mt-2 text-sm text-neutral-200">
    {#if action === 'report'}
      После подтверждения Secretary передаст последний отчёт в GPT-Live для обсуждения.
    {:else if action === 'status'}
      GPT-Live получит статус и до 2000 символов готового ответа. В нём могут быть личные данные.
    {:else if action === 'context'}
      После подтверждения Secretary передаст в GPT-Live недавний контекст чата. В нём могут быть личные данные.
    {:else if action === 'secretary' && thread === 1}
      Сообщение попадёт в обычный чат Secretary. Доступны поиск, напоминания, работа с файлами и другие инструменты.
    {/if}
  </div>
  {#if needsText}
    <label>Поручение<textarea rows="3" maxlength="4000" bind:value={text}></textarea></label>
  {:else}
    <p class="mt-2 break-words text-neutral-300">{proposal.text}</p>
  {/if}
  {/if}
  <div class="mt-4 flex gap-2">
    <button class="bg-neutral-700" onclick={reject}>Отклонить</button>
    <button class="bg-neutral-100 text-black disabled:opacity-40" disabled={!valid}
      onclick={confirmProposal}>{proposal.preview ? 'Передать в GPT-Live' : ['status','context','report'].includes(action) ? 'Проверить данные' : 'Подтвердить'}</button>
  </div>
</dialog>

<style>
  label { display: grid; gap: .25rem; margin-top: .75rem; }
  select, textarea { width: 100%; min-width: 0; background: #262626; padding: .6rem; }
  select, textarea, button { min-height: 44px; border-radius: .6rem; }
  button { flex: 1; }
</style>
