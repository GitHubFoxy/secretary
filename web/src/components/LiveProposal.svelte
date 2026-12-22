<script>
  import { availableTools, fieldsFor, safeArgs, toolDecision, toolLabels } from '../live-tools.js';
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
  const tasks = proposal.tasks ?? [];
  const targets = proposal.threads ?? [];
  const threads = targets.filter(item => item.id !== 1);
  const specialists = threads.filter(item => !item.live);
  let thread = $state(1);
  let dialog;
  const tools = availableTools(proposal.tools);
  const suggested = !proposal.preview && tools.find(t => t.name === proposal.tool?.name);
  const legacy = (proposal.preview || !proposal.tool) && Object.hasOwn(actions, proposal.action) && (tasks.length || !needsTask(proposal.action));
  let action = $state(suggested ? 'tool:' + suggested.name : legacy ? proposal.action : '');
  let values = $state(suggested ? safeArgs(proposal.tool.args, fieldsFor(suggested)) : {});
  const tool = $derived(tools.find(t => action === 'tool:' + t.name));
  const fields = $derived(tool ? fieldsFor(tool) : []);
  const decision = $derived(tool?.name === 'delivery' && proposal.tool?.requiresTarget && !values?.id
    ? null : toolDecision(tool, fields, values, specialists));
  let text = $state(proposal.tool && !proposal.preview ? '' : proposal.text ?? '');
  let task = $state(tasks.find(t => t.id === proposal.task)?.id);
  function needsTask(value) { return ['followup', 'cancel', 'status'].includes(value); }
  const needsText = $derived(['start', 'followup', 'secretary'].includes(action));
  const valid = $derived(tool ? !!decision : Object.hasOwn(actions, action) && (!needsText || text.trim()) &&
    (action !== 'secretary' || targets.some(t => t.id === thread)) &&
    (!needsTask(action) || tasks.some(t => t.id === task)));

  onMount(() => {
    dialog.showModal();
    return () => dialog.close();
  });

  function confirmProposal() {
    if (!valid) return;
    if (tool) return ondecide(proposal, decision);
    const legacyDecision = {action, task:needsTask(action) ? task : 0, text:text.trim()};
    if (action === 'secretary') legacyDecision.thread = thread;
    ondecide(proposal, legacyDecision);
  }

  function reject() {
    ondecide(proposal, {action:'reject', task:0, text:''});
  }
</script>

<dialog bind:this={dialog} aria-labelledby="proposal-title" aria-describedby="proposal-sharing"
  oncancel={reject} onkeydown={event => event.stopPropagation()}
  class="accent-neutral-100 **:focus-visible:outline-white m-auto max-h-[90dvh] w-[min(24rem,92vw)] overflow-auto rounded-2xl bg-neutral-900 p-4 text-sm text-white backdrop:bg-black/60 [color-scheme:dark]">
  <h2 id="proposal-title" class="text-base font-semibold">Подтверждение действия</h2>
  <p id="proposal-sharing" class="mt-1 text-neutral-300">Голосовой сервис получит статус действия. Отчёты приходят без звука.</p>
  {#if proposal.preview}
    <p class="mt-3">Голосовому сервису будут переданы следующие данные. При изменении текста потребуется повторное подтверждение.</p>
    <pre class="my-3 max-h-[45dvh] overflow-auto whitespace-pre-wrap break-all rounded-lg bg-black p-3 text-xs">{proposal.preview}</pre>
  {:else if suggested?.name === 'android_action'}
    <p class="mt-3">На устройстве этого звонка</p>
    <p class="mt-2 text-base font-semibold">{proposal.text}</p>
    {#if decision}
      <dl class="mt-2 rounded-lg bg-black p-3">
        <dt>Действие</dt><dd>{decision.args.action}</dd>
        <dt>Приложение</dt><dd>{decision.args.target}</dd>
      </dl>
    {/if}
  {:else}
  <label>Действие
    <select bind:value={action} onchange={() => values = {}}>
      <option disabled value="">Выберите действие</option>
      {#each Object.entries(actions) as [value, label]}
        <option {value} disabled={needsTask(value) && !tasks.length}>{label}</option>
      {/each}
      {#each tools as item}
        <option value={'tool:' + item.name}>{toolLabels[item.name]} · {item.name}</option>
      {/each}
    </select>
  </label>
  {#if tool}
    {#if !values}
      <p>Параметры предложения скрыты. Заполните форму вручную.</p>
      <button onclick={() => values = {}}>Очистить параметры</button>
    {:else}
      {#if tool.name === 'schedule_add'}<p>Заполните одно поле времени — повтор или однократный запуск.</p>{/if}
      {#each fields as field (tool.name + ':' + field.key)}
        {@const key = field.key}
        <label>
          {field.thread ? 'Тред' : field.label}{field.required ? ' *' : ''}
          {#if field.thread}
            <select bind:value={values[key]}>
              {#if tool.name === 'schedule_add'}
                <option value={undefined}>Secretary (по умолчанию)</option>
              {:else if tool.name === 'delivery' && !proposal.tool?.requiresTarget}
                <option value={undefined}>Последняя отправка в этом звонке</option>
              {:else}
                <option disabled value={undefined}>Выберите тред</option>
              {/if}
              {#each specialists as target}
                <option value={target.id}>#{target.id} · {target.name} {target.folder ?? ''} {target.node ?? ''}</option>
              {/each}
            </select>
          {:else if field.enum || field.type === 'boolean'}
            <select bind:value={values[key]}>
              <option value={undefined}>Не задано</option>
              {#each field.enum ?? [true, false] as option}
                <option value={option}>{typeof option === 'boolean' ? option ? 'Да' : 'Нет' : option}</option>
              {/each}
            </select>
          {:else if ['number','integer'].includes(field.type)}
            <input type="number" step={field.type === 'integer' ? 1 : 'any'} bind:value={values[key]} />
          {:else}
            <textarea rows={['message','text','body','content'].includes(key) ? 3 : 1} bind:value={values[key]}></textarea>
          {/if}
        </label>
      {/each}
      {#if decision}
        <p class="mt-3">Подтвердите вызов <strong>{tool.name}</strong></p>
        <dl class="rounded-lg bg-black p-3 break-all">
          {#each Object.entries(decision.args) as [key, value]}
            <dt class="text-neutral-300">{key}</dt>
            <dd class="whitespace-pre-wrap">{JSON.stringify(value)}</dd>
          {:else}
            <dd>Без параметров</dd>
          {/each}
        </dl>
      {:else}
        <p class="mt-2">Проверьте параметры и заполните обязательные поля (*).</p>
      {/if}
    {/if}
  {:else}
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
        {#each tasks as item}
          <option value={item.id}>#{item.id} · {item.name}</option>
        {/each}
      </select>
    </label>
  {/if}
  <div role="status" class="mt-2 text-sm text-neutral-200">
    {#if action === 'report'}
      После подтверждения Secretary передаст последний отчёт голосовому сервису для обсуждения.
    {:else if action === 'status'}
      Голосовой сервис получит статус и до 2000 символов готового ответа. В нём могут быть личные данные.
    {:else if action === 'context'}
      После подтверждения Secretary передаст голосовому сервису недавний контекст чата. В нём могут быть личные данные.
    {:else if action === 'secretary' && thread === 1}
      Сообщение попадёт в обычный чат Secretary. Доступны поиск, напоминания, работа с файлами и другие инструменты.
    {/if}
  </div>
  {#if needsText}
    <label>Поручение<textarea rows="3" maxlength="4000" bind:value={text}></textarea></label>
  {:else if action && !proposal.tool}
    <p class="mt-2 break-words text-neutral-300">{proposal.text}</p>
  {/if}
  {/if}
  {/if}
  <div class="mt-4 flex gap-2">
    <button class="bg-neutral-700" onclick={reject}>Отклонить</button>
    <button class="bg-neutral-100 text-black disabled:opacity-40" disabled={!valid}
      onclick={confirmProposal}>{proposal.preview ? 'Передать голосовому сервису' : ['status','context','report'].includes(action) ? 'Проверить данные' : 'Подтвердить'}</button>
  </div>
</dialog>

<style>
  label { display: grid; gap: .25rem; margin-top: .75rem; }
  input, select, textarea { width: 100%; min-width: 0; background: #262626; padding: .6rem; }
  input, select, textarea, button { min-height: 44px; border-radius: .6rem; }
  button { flex: 1; }
</style>
