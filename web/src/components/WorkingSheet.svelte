<script>
  import Icon from './Icon.svelte';
  let { sessions, working, onvisibility, onselect } = $props();
  let dialog = $state();
  const parents = $derived(new Map(sessions.filter(s => !s.secretary).map(s => [s.id, s.name || `Сессия #${s.id}`])));

  export function close() { dialog.close(); }

  export function open() {
    document.activeElement?.blur();
    dialog.showModal();
    onvisibility(true);
    dialog.querySelector('ul').scrollTop = 0;
  }
</script>

<dialog bind:this={dialog} onclose={() => onvisibility(dialog.open)} aria-label="Сейчас работают"
  class="fixed inset-x-0 top-auto bottom-0 mx-auto mb-0 w-full max-w-md rounded-t-3xl border border-neutral-800 bg-[#151515] px-2 text-neutral-100 backdrop:bg-black/60"
  onclick={e => { const r = dialog.getBoundingClientRect(); if (e.target === dialog && (e.clientY < r.top || e.clientX < r.left || e.clientX > r.right)) dialog.close(); }}>
  <div class="mx-auto mt-2 h-1 w-8 rounded-full bg-neutral-600"></div>
  <div class="flex items-center justify-between pl-3">
    <h2 class="text-base font-semibold">Сейчас работают <span class="ml-1 text-sm text-neutral-400">{working.length}</span></h2>
    <button class="icon-btn" aria-label="Закрыть" onclick={() => dialog.close()}><Icon name="close" /></button>
  </div>
  <ul class="min-h-0 divide-y divide-neutral-800 overflow-y-auto overscroll-y-contain">
    {#each working as agent (agent.id)}
      {@const parent = parents.get(agent.parent_id)}
      <li>
        <button class="flex min-h-[54px] w-full items-center gap-3 rounded-xl px-3 py-1 text-left hover:bg-neutral-800 active:bg-neutral-700"
          onclick={() => { dialog.close(); onselect(agent.id); }}>
          <span class="mx-1 size-2 shrink-0 rounded-full bg-emerald-400 ring-5 ring-emerald-400/10"></span>
          <span class="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">{agent.name || `Сессия #${agent.id}`}
            {#if parent}<span class="block text-xs text-neutral-400">{parent}</span>{/if}
          </span>
          <span class="-rotate-90 text-neutral-500"><Icon name="chevron" /></span>
        </button>
      </li>
    {:else}
      <li class="p-4 text-sm text-neutral-400">Все завершили работу</li>
    {/each}
  </ul>
</dialog>

<style>
  dialog[open] {
    display: flex;
    flex-direction: column;
    max-height: min(510px, 85dvh);
    padding-bottom: max(10px, env(safe-area-inset-bottom));
  }
</style>
