<script>
  import Icon from './Icon.svelte';
  let { title, working = 0, onworking, status = '', machine = '', ready = false, connected = false, onmenu, onsettings, oncall, onnotes, notesCount = 0 } = $props();
</script>

<header class="flex items-center gap-2 border-b border-neutral-900 px-2 py-2">
  <button class="icon-btn" aria-label="Список сессий" onclick={onmenu}>
    <Icon name="menu" />
  </button>
  <div class="min-w-0 flex-1 px-1">
    <h1 class="truncate text-sm font-medium text-neutral-100">{title}</h1>
    <div class="flex items-center gap-1.5 text-xs text-neutral-500">
      {#if machine}
        <span role="status" class="flex min-w-0 items-center gap-1.5 text-neutral-300">
          <span aria-hidden="true" class="size-1.5 shrink-0 rounded-full {ready ? 'bg-green-500' : 'bg-amber-400'}"></span>
          <span class="break-all">{machine}{!connected ? ' · Нет связи с Host' : ''}</span>
        </span>
      {:else}
      <span role="status" aria-label={connected ? 'Связь с Host установлена' : 'Нет связи с Host'} class="flex items-center gap-1.5">
        <span aria-hidden="true" class="size-1.5 rounded-full {connected ? 'bg-green-500' : 'bg-neutral-500'}"></span>
        {#if !connected}Нет связи{/if}
      </span>
      {/if}
      {#if status}<span>{status}</span>{/if}
      {#if working && onworking}
        <button class="animate-pulse -my-1 flex shrink-0 items-center gap-0.5 py-1 text-left text-xs text-neutral-300" aria-haspopup="dialog" onclick={onworking}>{working} working...<Icon name="chevron" class="size-3.5" /></button>
      {:else if !machine}
        <p role="status" class="text-xs text-neutral-500">idle</p>
      {/if}
    </div>
  </div>
  <button class="icon-btn relative" aria-label="Заметки: {notesCount}" onclick={onnotes}><Icon name="notes" /><span class="absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-neutral-100 px-1 text-[10px] font-semibold leading-none text-neutral-950">{notesCount}</span></button>
  <button class="icon-btn" aria-label="Позвонить" onclick={oncall}>
    <Icon name="phone" />
  </button>
  <button class="icon-btn" aria-label="Настройки сессии" onclick={onsettings}>
    <Icon name="more" />
  </button>
</header>
