<script>
  import { untrack } from 'svelte';
  import { harnessInfo } from '../agents.js';
  import Icon from './Icon.svelte';

  let { agent, connected, request } = $props();
  let catalog = $state(null);
  let error = $state('');
  let busy = $state(false);
  let generation = 0;
  const id = $derived(agent?.id);
  const harness = $derived(agent?.harness);
  const remote = $derived(agent?.node_id != null);
  const skills = $derived(catalog?.items.filter(item => item.skill && !item.ambiguous) ?? []);
  const commands = $derived(catalog?.items.filter(item => !item.skill && !item.ambiguous) ?? []);
  const ambiguous = $derived(catalog?.items.filter(item => item.ambiguous) ?? []);

  async function load() {
    const current = ++generation;
    catalog = null;
    error = '';
    busy = true;
    try {
      const result = await request({type:'agentSkills', id});
      if (current !== generation) return;
      if (result.id !== id || result.harness !== harness || !Array.isArray(result.items))
        throw Error('Каталог изменился. Обновите список.');
      catalog = result;
    } catch (e) {
      if (current === generation) error = e.message;
    } finally {
      if (current === generation) busy = false;
    }
  }

  $effect(() => {
    if (connected && id && !remote) untrack(load);
    return () => { generation++; catalog = null; busy = false; error = ''; };
  });
</script>

{#snippet rows(items)}
  <ul class="divide-y divide-neutral-800 rounded-xl border border-neutral-800 bg-neutral-900/50">
    {#each items as item (item.name)}
      <li class="px-3.5 py-3 [overflow-wrap:anywhere]">
        <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <span class="text-sm font-medium text-neutral-100">{item.name}</span>
          <span class="text-xs text-neutral-400">{item.sources.map(source => harnessInfo(source).title).join(' · ')}</span>
        </div>
        <p class="mt-1 text-[13px] leading-5 text-neutral-400">{item.description || 'Описание не предоставлено'}</p>
      </li>
    {/each}
  </ul>
{/snippet}

<section aria-busy={busy} class="flex flex-col gap-3">
  <div class="flex items-center justify-between gap-2">
    <div class="min-w-0">
      <h2 class="truncate text-sm font-medium">{agent?.name || (agent ? 'Сессия #' + id : 'Чат не выбран')}</h2>
      {#if agent}<p class="text-xs text-neutral-400">{harnessInfo(harness).title} · #{id}</p>{/if}
    </div>
    {#if agent && !remote}
      <button class="btn-ghost flex items-center gap-1.5 disabled:opacity-50" disabled={busy || !connected} onclick={load}>
        <Icon name="refresh" class="size-4" />Обновить
      </button>
    {/if}
  </div>
  {#if remote}
    <p class="text-sm text-neutral-400">Удалённая машина не передаёт каталог навыков. Навыки Host здесь не показываются.</p>
  {:else if !connected}
    <p role="status">Нет связи с Host</p>
  {:else if busy}
    <p role="status" class="text-sm text-neutral-400">Проверяю доступные навыки…</p>
  {:else if error}
    <p role="alert" class="text-sm text-red-400">{error}</p>
  {:else if catalog}
    <h3 class="text-sm">Доступные навыки · {skills.length}</h3>
    {#if skills.length}
      <p class="text-xs text-neutral-400">Только включённые навыки из каталога агента. Права на инструменты проверяются при выполнении.</p>
      {@render rows(skills)}
    {:else}
      <p class="text-sm text-neutral-400">Адаптер не подтвердил доступные навыки.</p>
    {/if}
    {#if catalog.warning}<p class="text-sm text-amber-200">{catalog.warning}</p>{/if}
    {#if ambiguous.length}
      <h3 class="text-sm">Совпадают имена · {ambiguous.length}</h3>
      <p class="text-xs text-neutral-400">По имени нельзя однозначно выбрать навык.</p>
      {@render rows(ambiguous)}
    {/if}
    {#if commands.length}
      <h3 class="text-sm">Команды агента · {commands.length}</h3>
      <p class="text-xs text-neutral-400">Адаптер не уточняет, какие из этих команд запускают навыки.</p>
      {@render rows(commands)}
    {/if}
  {/if}
</section>
