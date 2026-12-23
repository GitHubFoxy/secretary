<script>
  import { getContext } from 'svelte';
  import { prefersReducedMotion } from 'svelte/motion';
  import { machineInfo } from '../nodes.js';
  import { fade, fly } from 'svelte/transition';
  import Icon from './Icon.svelte';
  import { Capacitor } from '@capacitor/core';
  import { harnessInfo, modelLabel } from '../agents.js';
  import { ownerInitial, ownerLabel } from '../owner.js';
  let { unread = {}, open = false, sessions = [], nodes = [], revoked = [], onmachines, selected, connected = false, ownerName = '', onstopgroup, onhide, onrestore, sessionHref, onselect, onclose, onprofile, onlimits, onapps, ondownloads } = $props();

  function follow(event, id) {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onselect(id);
  }

  let hiddenOpen = $state(false);
  let offset = $state(0), dragging = $state(false);
  let startX, startY, direction;
  $effect(() => { if (open) offset = 0; });

  function touchStart(e) {
    if (e.touches.length !== 1) return;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    direction = undefined;
  }

  function touchMove(e) {
    if (startX === undefined) return;
    const x = e.touches[0].clientX - startX;
    const y = e.touches[0].clientY - startY;
    if (!direction && Math.max(Math.abs(x), Math.abs(y)) > 8) direction = Math.abs(x) > Math.abs(y) ? 'horizontal' : 'vertical';
    if (direction === 'horizontal') {
      dragging = true;
      offset = Math.min(0, x);
    }
  }

  function touchEnd(e) {
    if (dragging && e.type !== 'touchcancel' && -offset > e.currentTarget.offsetWidth / 3) onclose();
    else offset = 0;
    dragging = false;
    startX = undefined;
  }
  const secretary = $derived(sessions.find(s => s.secretary));
  const secretaryId = $derived(secretary?.id);
  function groups(list) {
    const ids = new Set(list.map(s => s.id));
    function node(session) {
      const workers = list.filter(w => w.parent_id === session.id).map(node);
      return {
        session, workers,
        selectedBelow: workers.some(w => w.session.id === selected || w.selectedBelow),
        unreadBelow: workers.reduce((n,w) => n + (unread[w.session.id] ?? 0) + w.unreadBelow, 0),
      };
    }
    return list.filter(s => !s.parent_id || s.parent_id === secretaryId || !ids.has(s.parent_id)).map(node);
  }
  const visibleGroups = $derived(groups(sessions.filter(s => !s.internal && !s.hidden)));
  const hiddenSessions = $derived(sessions.filter(s => !s.internal && s.hidden));
  const hiddenGroups = $derived(groups(hiddenSessions));

  const expandedKey = getContext('storageKey')?.('expanded-specialists');
  function readExpanded() {
    try { return new Set(expandedKey && JSON.parse(localStorage.getItem(expandedKey))); }
    catch { return new Set(); }
  }
  let expanded = $state(readExpanded());
  function toggle(id) {
    const next = new Set(expanded);
    next.has(id) ? next.delete(id) : next.add(id);
    expanded = next;
    try { if (expandedKey) localStorage.setItem(expandedKey, JSON.stringify([...next])); } catch { /* In memory only. */ }
  }

  const statusText = { running: 'работает', idle: 'свободен', interrupted: 'прерван', stopped: 'остановлен' };
  const dotClass = {
    running: 'signal bg-emerald-500 shadow-[0_0_0_3px_rgba(16,185,129,0.22)]',
    idle: 'bg-neutral-600',
    interrupted: 'bg-amber-500',
    stopped: 'bg-red-500/70',
  };
</script>

<svelte:window onkeydown={e => { if (open && e.key === 'Escape') onclose(); }} />

{#snippet badge(count)}
  {#if count > 0}
    <span class="shrink-0 rounded-full bg-white px-1.5 text-xs font-semibold text-black" aria-label="Непрочитанные ответы: {count}">{count}</span>
  {/if}
{/snippet}

{#snippet agentLine(s)}
  <span class="flex items-center gap-1 truncate text-xs text-neutral-500"><Icon name={s.harness} class="size-3 shrink-0 {harnessInfo(s.harness).accent}" />{modelLabel(s.model)}{#if s.reasoning}<span>· {s.reasoning}</span>{/if}</span>
{/snippet}

{#snippet sessionRow(node, worker = false)}
  {@const { session:s, workers } = node}
  {@const title = s.name || `Сессия #${s.id}`}
  {@const active = selected === s.id}
  {@const unfolded = expanded.has(s.id) || node.selectedBelow}
  <div class="group flex items-center rounded-lg transition-colors {active ? 'bg-neutral-900 ring-1 ring-neutral-800' : 'hover:bg-neutral-900/70'}">
    <a href={sessionHref(s.id)} class="min-w-0 flex-1 cursor-pointer rounded-lg text-left {worker ? 'px-2.5 py-1.5' : 'px-3 py-2'}" onclick={e => follow(e, s.id)}>
      <span class="flex min-w-0 items-center gap-2">
        <span class="size-1.5 shrink-0 rounded-full {dotClass[s.status] ?? 'bg-neutral-600'}" aria-hidden="true" title={statusText[s.status] ?? s.status}></span>
        <span class="min-w-0 flex-1 truncate {worker ? 'text-xs' : 'text-sm'} {active ? 'text-neutral-100' : worker ? 'text-neutral-400' : 'text-neutral-200'}">{title}</span>
        {@render badge((unread[s.id] ?? 0) + (unfolded ? 0 : node.unreadBelow))}
      </span>
      {#if s.group_lead}
        <span class="block pl-3.5 text-xs text-neutral-400">Ответственный</span>
      {/if}
      {#if active || s.node_id != null || nodes.length}
        <span class="flex items-baseline gap-1 whitespace-nowrap pl-3.5 text-xs text-neutral-400">
          {#if s.node_id != null || nodes.length}
            {@const {name, label} = machineInfo(s.node_id, nodes, connected, revoked)}
            <span class="max-w-[55%] shrink-0 truncate" title={label}>
              <span aria-hidden="true">{name}</span>
              <span class="sr-only">{label}</span>
            </span>
            <span aria-hidden="true">·</span>
          {/if}
          <span class="truncate font-mono text-[11px]" dir="rtl" title={s.folder}><bdi>{s.folder}</bdi></span>
        </span>
      {/if}
      {#if active}
        <span class="mt-0.5 block truncate pl-3.5 text-xs text-neutral-500">{statusText[s.status] ?? s.status} · {modelLabel(s.model)}{#if s.reasoning}{' · '}{s.reasoning}{/if}</span>
        {#if s.branch}<span class="block truncate pl-3.5 font-mono text-[11px] text-neutral-600">{s.branch}</span>{/if}
      {/if}
    </a>
    <!-- Вне ссылки чата: так иконка стоит по центру строки, на одном уровне с кнопками справа, сколько бы строк ни было. -->
    <Icon name={s.harness} class="mx-1.5 size-3.5 shrink-0 {harnessInfo(s.harness).accent}" />
    {#if workers.length}
      <button class="flex h-8 min-w-12 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-lg border border-neutral-800 px-2 text-xs text-neutral-400 transition-colors hover:border-neutral-600 hover:text-neutral-100" aria-expanded={unfolded} aria-label={`${unfolded ? 'Свернуть' : 'Показать'} Workers: ${workers.length}`} onclick={() => toggle(s.id)}>
        <Icon name="chevron" class="size-3.5 transition-transform {unfolded ? '' : '-rotate-90'}" />{workers.length}
      </button>
    {/if}
    {#if s.hidden}
      <button class="icon-btn mr-1 shrink-0 disabled:cursor-not-allowed disabled:opacity-30" aria-label={`Вернуть сессию ${title} в список`} title="Вернуть в список" disabled={!connected} onclick={() => onrestore(s)}>
        <Icon name="eye" />
      </button>
    {:else}
      <button class="icon-btn mr-1 shrink-0 disabled:cursor-not-allowed disabled:opacity-30" aria-label={`Скрыть сессию ${title} из списка`} title="Скрыть из списка" disabled={!connected} onclick={() => onhide(s)}>
        <Icon name="eye-off" />
      </button>
    {/if}
  </div>
  {#if s.group_lead && !s.hidden && (unfolded || !workers.length) && s.status !== 'stopped'}
    <button class="ml-6 self-start rounded px-2 py-1 text-xs text-red-300 hover:bg-neutral-800 disabled:opacity-40"
      disabled={!connected} aria-label={`Остановить группу ${title}`}
      onclick={() => { if (confirm(`Остановить «${title}» и всех исполнителей? Очередь группы будет отменена.`)) onstopgroup(s.id); }}>
      Остановить группу
    </button>
  {/if}
  {#if unfolded}
    <div class="ml-3.5 mt-0.5 mb-1 flex flex-col gap-0.5 border-l border-neutral-800 pl-2.5">
      {#each workers as w (w.session.id)}{@render sessionRow(w, true)}{/each}
    </div>
  {/if}
{/snippet}

{#if open}
  <button class="fixed inset-0 z-10 cursor-default bg-black/60" aria-label="Закрыть список" onclick={onclose} transition:fade={{ duration: prefersReducedMotion.current ? 0 : 110 }}></button>
  <div style:bottom="var(--voice-preview-bottom, 0px)" class="fixed inset-y-0 left-0 z-20 w-80 max-w-[85vw]" transition:fly={{ x: -320, duration: prefersReducedMotion.current ? 0 : 150 }}>
  <aside class="flex h-full flex-col border-r border-neutral-900 bg-neutral-950" style:transform="translateX({offset}px)" style:transition={dragging ? 'none' : 'transform 150ms ease-out'} style:touch-action="pan-y" ontouchstart={touchStart} ontouchmove={touchMove} ontouchend={touchEnd} ontouchcancel={touchEnd}>
    <div class="flex items-center justify-between border-b border-neutral-900 px-4 py-3">
      <a href={sessionHref(secretaryId)} class="min-w-0 cursor-pointer text-left" aria-label="Открыть основной чат" onclick={e => follow(e, secretaryId)}>
        <span class="flex items-center gap-2 text-sm font-semibold text-neutral-100">Secretary {@render badge(unread[secretaryId])}</span>
        {#if secretary}{@render agentLine(secretary)}{/if}
      </a>
      <button class="icon-btn" aria-label="Закрыть" onclick={onclose}>
        <Icon name="close" />
      </button>
    </div>
    <nav class="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2">
      {#each visibleGroups as g (g.session.id)}
        <div class="flex flex-col gap-0.5">{@render sessionRow(g)}</div>
      {/each}
      {#if hiddenSessions.length}
        <div class="mt-2 border-t border-neutral-900 pt-2">
          <button class="flex w-full cursor-pointer items-center justify-between rounded-lg px-3 py-2 text-left text-sm text-neutral-400 transition-colors hover:bg-neutral-900 hover:text-neutral-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-neutral-300" aria-expanded={hiddenOpen} onclick={() => (hiddenOpen = !hiddenOpen)}>
            <span>Скрытые · {hiddenSessions.length}</span>
            <Icon name="chevron" class="size-4 transition-transform {hiddenOpen ? 'rotate-180' : ''}" />
          </button>
          {#if hiddenOpen}
            <div class="mt-1 flex flex-col gap-1">
              {#each hiddenGroups as g (g.session.id)}
                <div class="flex flex-col gap-0.5">{@render sessionRow(g)}</div>
              {/each}
            </div>
          {/if}
        </div>
      {/if}
    </nav>
    {#snippet menuItem(icon, label, action)}
      <div class="px-2 pb-1">
        <button class="flex w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-neutral-200 transition-colors hover:bg-neutral-900 hover:text-neutral-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-neutral-300" onclick={action}>
          <span class="grid size-8 shrink-0 place-items-center text-neutral-400" aria-hidden="true"><Icon name={icon} class="size-5" /></span>
          <span class="min-w-0 truncate">{label}</span>
        </button>
      </div>
    {/snippet}
    {@render menuItem('machine', 'Подключить машину', onmachines)}
    {@render menuItem('apps', 'Приложения', onapps)}
    {#if Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('Downloads')}
      {@render menuItem('download', 'Загрузки', ondownloads)}
    {/if}
    <div class="flex items-center gap-1 border-t border-neutral-900 p-2">
      <button class="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors hover:bg-neutral-900" title="Настройки" onclick={onprofile}>
        <span class="grid size-8 shrink-0 place-items-center rounded-full bg-neutral-800 text-sm font-medium text-neutral-100" aria-hidden="true">{ownerInitial(ownerName)}</span>
        <span class="truncate text-sm text-neutral-200">{ownerLabel(ownerName)}</span>
      </button>
      <button class="icon-btn shrink-0" aria-label="Лимиты" title="Лимиты" onclick={onlimits}>
        <Icon name="gauge" />
      </button>
    </div>
  </aside>
  </div>
{/if}
