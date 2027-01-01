<script>
  import { skillCatalog } from '../skill-catalog.svelte.js';
  import Icon from './Icon.svelte';

  let { agent, request } = $props();
  // SkillsScreen remounts this section on agent change or disconnect.
  const view = skillCatalog(
    command => request(command ?? {type:'textSkills', id:agent.id}),
    'Процедуры недоступны.',
  );
  const {catalog, busy, error} = $derived(view.state);
  const {load} = view;

  function rollback(item, version) {
    if (busy || view.disposed) return;
    const {scope, epoch} = catalog;
    const {name, version:expected} = item;
    if (confirm(`Откатить «${name}» с версии ${expected} к версии ${version}?`))
      load({type:'textSkillRollback', id:agent.id, scope, epoch, name, version, expected});
  }
</script>

<section class="mb-5 rounded-xl border border-neutral-800 bg-neutral-900/50 px-3 py-2 text-sm [overflow-wrap:anywhere]" aria-busy={busy}>
  <div class="flex items-center justify-between gap-2">
    <h2 class="font-medium">Обученные процедуры</h2>
    <button class="icon-btn disabled:opacity-50" aria-label="Обновить процедуры" disabled={busy} onclick={() => load()}>
      <Icon name="refresh" class="size-4" />
    </button>
  </div>
  <div class="mb-2 text-xs leading-5 text-neutral-400">
    <p>{agent.name || 'Агент'} · #{agent.id}</p>
    <p>Обучить в чате<br /><span class="text-neutral-200">Для задачи „Отчёт“ всегда: сначала выводи итог</span></p>
    <p>Можно задать стиль, порядок полей, сортировку или группировку. Например, «пиши кратко» или «группируй по проекту».</p>
    <p>Применить снова<br /><span class="text-neutral-200">Для задачи „Отчёт“: подведи итоги недели</span></p>
  </div>
  {#if error}
    <p role="alert" class="py-1 text-red-400">{error}</p>
  {:else if busy && !catalog}
    <p role="status" class="py-1 text-neutral-400">Обновляю процедуры…</p>
  {:else if catalog}
    {#each catalog.items as item (item.name)}
      <details class="border-t border-neutral-800">
        <summary class="cursor-pointer py-3">{item.name} <span class="text-xs text-neutral-400">· версия {item.version}</span></summary>
        <p class="whitespace-pre-wrap rounded-lg bg-neutral-950 p-3">{item.text}</p>
        <h3 class="mt-3 text-xs text-neutral-400">Журнал версий</h3>
        {#each new Set([item.version, ...item.versions]) as version}
          <div class="flex flex-wrap items-center justify-between gap-2 py-2">
            <span>Версия {version}</span>
            {#if version === item.version}
              <span class="text-xs text-neutral-400">Текущая</span>
            {:else}
              <button class="btn-ghost disabled:opacity-50" disabled={busy} aria-label={`Откатить к версии ${version}`} onclick={() => rollback(item, version)}>Откатить</button>
            {/if}
          </div>
        {/each}
      </details>
    {:else}
      <p class="py-1 text-xs text-neutral-400">Обученных процедур пока нет</p>
    {/each}
  {/if}
</section>
