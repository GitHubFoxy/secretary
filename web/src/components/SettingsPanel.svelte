<script>
  import MachineSetupHint from './MachineSetupHint.svelte';
  import Icon from './Icon.svelte';
  import ModelPicker from './ModelPicker.svelte';
  import { machineLabel } from '../nodes.js';
  import { allowedHarnesses, canCreate, selectDraft, validFolder } from '../thread-form.js';
  import { harnessInfo } from '../agents.js';
  // Два разных действия на двух экранах: «этот чат» меняет агента текущего чата, «новый тред» создаёт отдельный чат.
  let { session, nodes, initialNodeId, connected = false, onsave, oncreate, onstop, onrename } = $props();

  let chatValid = $state(false), threadValid = $state(false);
  let screen = $state(initialNodeId === undefined ? 'chat' : 'thread');
  let chat = $state({ harness: session.harness, model: session.model, reasoning: session.reasoning ?? null });
  let name = $state('');
  const drafts = $state([]);
  let thread = $state(selectDraft(drafts, session, nodes, initialNodeId));
  const changed = $derived(chat.harness !== session.harness || chat.model !== session.model || chat.reasoning !== (session.reasoning ?? null));
  const target = $derived(harnessInfo(chat.harness).title);
  const options = $derived(allowedHarnesses(nodes, thread.nodeId));
  const chatOptions = $derived(allowedHarnesses(nodes, session.node_id ?? null));
  const machine = $derived(nodes.find(n => n.id === thread.nodeId));
  const revoked = $derived(thread.nodeId !== null && !machine);
  const ready = $derived(connected && threadValid && canCreate(thread, nodes));

  function chooseMachine(id) {
    threadValid = false;
    thread = selectDraft(drafts, session, nodes, id);
  }
</script>

{#if screen === 'chat'}
  <div class="flex flex-col gap-4">
    {#if !session.secretary}
      <button type="button" class="flex min-w-0 cursor-pointer items-center gap-2 text-left disabled:cursor-not-allowed" disabled={!connected} onclick={onrename}>
        <span class="min-w-0">
          <span class="block truncate text-base font-semibold text-neutral-100">{session.name || `Сессия #${session.id}`}</span>
          <span class="block truncate font-mono text-[11px] text-neutral-500">{session.folder}</span>
        </span>
        <Icon name="pencil" class="size-3.5 shrink-0 text-neutral-500" />
      </button>
    {/if}

    <div class="flex flex-col gap-2">
      <span class="text-[11px] uppercase tracking-wide text-neutral-500">Кто отвечает в этом чате</span>
      <ModelPicker bind:valid={chatValid} remoteHarnesses={chatOptions} bind:harness={chat.harness} bind:model={chat.model} bind:reasoning={chat.reasoning} current={session.harness} />
    </div>

    {#if chat.harness !== session.harness}
      <p class="text-xs leading-snug text-amber-400/90">Чат и история останутся. {target} начнёт новую сессию и получит ваши сообщения и ответы агента (~30k токенов). Шаги и вызовы инструментов не переносятся.</p>
    {/if}
    <button type="button" class="btn w-full rounded-xl" disabled={!changed || !connected || !chatValid} onclick={() => onsave(chat)}>
      {!changed ? 'Без изменений' : chat.harness !== session.harness ? `Переключить этот чат на ${target}` : 'Применить к этому чату'}
    </button>

    <div class="divide-y divide-neutral-800/80 overflow-hidden rounded-xl border border-neutral-800 bg-neutral-900/50 text-sm">
      {#if !session.secretary || nodes.length}
        <button type="button" class="flex w-full cursor-pointer items-center gap-2 px-3.5 py-2.5 text-left text-neutral-200 transition-colors hover:bg-neutral-800/60" onclick={() => { screen = 'thread'; }}>
          <Icon name="plus" class="size-4 text-neutral-400" />
          <span class="shrink-0">Новый тред</span>
          {#if !session.secretary}
            <span class="min-w-0 truncate font-mono text-xs text-neutral-400">{session.folder}</span>
          {/if}
          <Icon name="chevron" class="ml-auto size-3.5 shrink-0 -rotate-90 text-neutral-600" />
        </button>
      {/if}
      <button type="button" class="w-full cursor-pointer px-3.5 py-2.5 text-left text-red-400 transition-colors hover:bg-red-950/30" onclick={onstop}>Остановить сессию</button>
    </div>
  </div>
{:else}
  <div class="flex flex-col gap-4">
    <button type="button" class="flex cursor-pointer items-center gap-1 self-start text-sm text-neutral-400 hover:text-neutral-200" onclick={() => (screen = 'chat')}>
      <Icon name="chevron" class="size-3.5 rotate-90" />Назад
    </button>
    <div>
      <h3 class="text-base font-semibold text-neutral-100">Новый тред</h3>
      <p class="text-xs text-neutral-500">Чат начнётся с пустого контекста. После создания изменить машину и папку нельзя.</p>
    </div>
    {#if nodes.length || thread.nodeId != null}
      <label class="text-sm">Машина
        <select class="field mt-1 w-full bg-neutral-900" value={thread.nodeId ?? ''} onchange={e => chooseMachine(e.currentTarget.value || null)}>
          <option value="">Host</option>
          {#each nodes as node (node.id)}
            <option value={node.id}>{machineLabel(node.id, nodes, connected)}</option>
          {/each}
          {#if revoked}
            <option value={thread.nodeId} disabled>Машина недоступна</option>
          {/if}
        </select>
      </label>
    {/if}
    {#if machine?.parentNodeId}
      <p class="text-xs text-neutral-400">Агент выполнит команды в Linux. Если машина спит, она запустится сама при первом задании.</p>
    {:else}
      <label class="text-sm">Папка на машине
        <input class="field mt-1 w-full font-mono" placeholder="Абсолютный путь" bind:value={thread.folder} />
        <span class="mt-1 block text-xs text-neutral-400">Папка на выбранной машине проверяется при запуске задания. Если путь неверный, создайте новый тред. Если папка удалена, восстановите её по тому же пути и повторите отправку.</span>
      </label>
      {#if !session.secretary && thread.nodeId === (session.node_id ?? null) && !revoked}
        <button type="button" class="break-all text-left text-xs text-neutral-300 underline" onclick={() => thread.folder = session.folder}>
          Использовать папку текущего чата · {session.folder}
        </button>
      {/if}
      {#if thread.nodeId != null && !revoked}
        <p class="text-xs text-neutral-400">Изображения можно отправлять только в Codex, когда удалённая машина в сети и Node обновлена. Остальные вложения и git worktree недоступны. Без связи текстовые сообщения подождут на Host.</p>
      {/if}
    {/if}
    <input class="rounded-xl border border-neutral-800 bg-transparent px-3.5 py-2.5 text-sm text-neutral-100 placeholder:text-neutral-600 focus:border-neutral-600 focus:outline-none" placeholder="Название (необязательно)" maxlength="100" bind:value={name} />
    {#if revoked}
      <p class="text-sm text-amber-300">Машина недоступна. Выберите другую машину.</p>
    {:else if options && !options.length}
      <MachineSetupHint online={connected && machine?.online} />
    {:else}
      {#key thread.nodeId}
        {@const draft = thread}
        <ModelPicker bind:valid={threadValid} remoteHarnesses={options} bind:harness={draft.harness} bind:model={draft.model} bind:reasoning={draft.reasoning} />
      {/key}
    {/if}
    <div class="sticky bottom-0 flex flex-col gap-2 border-t border-neutral-800 bg-neutral-950 py-2">
      <div class="max-h-[15dvh] overflow-auto break-all text-sm text-neutral-300" aria-live="polite">
        {revoked ? 'Машина недоступна' : machineLabel(thread.nodeId, nodes, connected)}
        <code class="block">{thread.folder.trim() || 'Укажите папку'}</code>
        {#if thread.folder.trim() && !validFolder(thread, nodes)}
          <span class="text-amber-300">Введите абсолютный путь на выбранной машине</span>
        {/if}
      </div>
      <button type="button" class="btn w-full rounded-xl" disabled={!ready} onclick={() => ready && oncreate({ ...thread, name, folder: thread.folder.trim() })}>Создать тред</button>
    </div>
  </div>
{/if}
