<script>
  import Icon from './Icon.svelte';
  import ModelPicker from './ModelPicker.svelte';
  import { machineLabel } from '../nodes.js';
  import { harnessInfo, harnesses } from '../agents.js';
  // Два разных действия на двух экранах: «этот чат» меняет агента текущего чата, «новый тред» создаёт отдельный чат.
  let { session, nodes, connected = false, onsave, oncreate, onstop, onrename } = $props();

  let chatValid = $state(false), threadValid = $state(false);
  let screen = $state('chat');
  let chat = $state({ harness: session.harness, model: session.model, reasoning: session.reasoning ?? null });
  let thread = $state({ name: '' });
  const changed = $derived(chat.harness !== session.harness || chat.model !== session.model || chat.reasoning !== (session.reasoning ?? null));
  const target = $derived(harnessInfo(chat.harness).title);
  const allowed = id => id == null ? null : nodes.find(n => n.id === id)?.harnesses ?? [];
  const options = $derived(allowed(thread.nodeId));
  const chatOptions = $derived(allowed(session.node_id));

  function chooseMachine(id) {
    thread.nodeId = id;
    thread.folder = !session.secretary && id === (session.node_id ?? null) ? session.folder : nodes.find(n => n.id === id)?.home ?? '';
    const available = allowed(id);
    const harness = !available || available.includes(session.harness)
      ? session.harness : harnesses.find(h => available.includes(h.value))?.value;
    thread.harness = harness;
    thread.model = harness === session.harness ? session.model : '';
    thread.reasoning = harness === session.harness ? session.reasoning : null;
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
        <button type="button" class="flex w-full cursor-pointer items-center gap-2 px-3.5 py-2.5 text-left text-neutral-200 transition-colors hover:bg-neutral-800/60" onclick={() => { chooseMachine(session.node_id ?? null); screen = 'thread'; }}>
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
      <p class="text-xs text-neutral-500">Чат начнётся с пустого контекста. Сменить машину после создания нельзя.</p>
    </div>
    {#if nodes.length || thread.nodeId != null}
      <label class="text-sm">Машина
        <select class="field mt-1 w-full bg-neutral-900" value={thread.nodeId ?? ''} onchange={e => chooseMachine(e.currentTarget.value || null)}>
          <option value="">Host</option>
          {#each nodes as node (node.id)}
            <option value={node.id}>{machineLabel(node.id, nodes, connected)}</option>
          {/each}
          {#if thread.nodeId != null && !nodes.some(n => n.id === thread.nodeId)}
            <option value={thread.nodeId} disabled>Машина недоступна</option>
          {/if}
        </select>
      </label>
    {/if}
    {#if session.secretary || thread.nodeId != null || session.node_id != null}
      <label class="text-sm">Папка на машине
        <input class="field mt-1 w-full font-mono" placeholder="Абсолютный путь" bind:value={thread.folder} />
      </label>
    {:else}
      <code class="break-all text-xs text-neutral-400">{thread.folder}</code>
    {/if}
    {#if thread.nodeId != null}
      <p class="text-xs text-neutral-400">Вложения и git worktree недоступны. Если машина не в сети, сообщения будут ждать на Host.</p>
    {/if}
    <input class="rounded-xl border border-neutral-800 bg-transparent px-3.5 py-2.5 text-sm text-neutral-100 placeholder:text-neutral-600 focus:border-neutral-600 focus:outline-none" placeholder="Название (необязательно)" maxlength="100" bind:value={thread.name} />
    {#if options && !options.length}
      <p class="text-sm text-amber-300">Нет доступных агентов</p>
    {:else}
      {#key thread.nodeId}
        <ModelPicker bind:valid={threadValid} remoteHarnesses={options} bind:harness={thread.harness} bind:model={thread.model} bind:reasoning={thread.reasoning} />
      {/key}
    {/if}
    <button type="button" class="btn w-full rounded-xl" disabled={!connected || !thread.folder.trim() || !threadValid || options?.length === 0} onclick={() => oncreate(thread)}>Создать тред</button>
  </div>
{/if}
