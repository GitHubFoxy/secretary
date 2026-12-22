<script>
  import Icon from './Icon.svelte';
  let { title, working = 0, onworking, machine = '', ready = false, status = '', reconnecting = false, connected = false, onmachine, onmenu, onsettings, oncall, calling = false, onnotes, notesCount = 0 } = $props();
  const plural = new Intl.PluralRules('ru');
  const agents = {one:'агент', few:'агента', many:'агентов'};
</script>

<header class="flex items-center gap-0 min-[380px]:gap-1 sm:gap-2 border-b border-neutral-900 px-1 min-[380px]:px-2 py-1.5">
  <button class="icon-btn" aria-label="Список сессий" onclick={onmenu}>
    <Icon name="menu" />
  </button>
  <div class="min-w-0 flex-1 px-1">
    <h1 class="truncate text-sm font-medium text-neutral-100">{title}</h1>
    <p role="status" aria-label={connected ? 'Связь с Host установлена' : 'Нет связи с Host'} class="flex h-4 items-center gap-1 whitespace-nowrap text-[11px] min-[380px]:text-xs">
      {#if machine}
        <span class="truncate {ready ? 'text-green-400' : 'text-amber-400'}">{machine}{!connected ? ' · Нет связи с Host' : ''}</span>
      {:else if connected}
        <span aria-hidden="true" class="signal size-1.5 rounded-full bg-green-500"></span>
        <span class="truncate text-neutral-400">{({idle:'На связи', running:'Работаю…', stopped:'Остановлено', interrupted:'Прервано'})[status] ?? status}</span>
      {:else}
        <span class="truncate text-amber-400">{reconnecting ? 'Нет связи · Переподключение…' : 'Нет связи'}</span>
      {/if}
      {#if machine && ready && status === "running"}<span class="shrink-0">Работает</span>{/if}
      {#if working > 0 && onworking}
        <span aria-hidden="true" class="text-neutral-500">·</span>
        <button class="-my-1 flex shrink-0 items-center gap-0.5 py-1 text-neutral-300 hover:text-white" aria-haspopup="dialog" onclick={onworking}>
          {working} {agents[plural.select(working)]}<Icon name="chevron" class="size-3.5" />
        </button>
      {/if}
    </p>
  </div>
  {#if onmachine}
    {@const warning = !connected || (machine && !ready)}
    <button class="icon-btn relative shrink-0" aria-label="Машина и папка" aria-haspopup="dialog"
      aria-description={machine || (connected ? 'Host · В сети' : 'Нет связи с Host')} title={machine || 'Host'} onclick={onmachine}>
      <Icon name={machine ? 'laptop' : 'monitor'} class="size-5 {warning ? 'text-amber-300' : machine ? 'text-emerald-400' : 'text-neutral-400'}" />
      {#if warning}<span aria-hidden="true" class="absolute right-0 top-0 rounded-full bg-amber-300 px-1 text-[10px] font-bold text-black">!</span>{/if}
    </button>
  {/if}
  <button class="icon-btn relative" aria-label="Заметки: {notesCount}" onclick={onnotes}><Icon name="notes" /><span class="absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-neutral-100 px-1 text-[10px] font-semibold leading-none text-neutral-950">{notesCount}</span></button>
  <button class="icon-btn size-11 bg-neutral-800 text-white hover:bg-neutral-700 focus-visible:outline-white disabled:text-neutral-400" disabled={!oncall || !connected} aria-label={calling ? 'Вернуться к звонку' : 'Позвонить'} title={calling ? 'Вернуться к звонку' : 'Позвонить Secretary'} onclick={oncall}>
    <Icon name="phone" />
  </button>
  <button class="icon-btn" aria-label="Настройки сессии" onclick={onsettings}>
    <Icon name="more" />
  </button>
</header>
