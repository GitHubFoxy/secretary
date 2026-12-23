<script>
  import Icon from './Icon.svelte';
  let { unread = 0, title, secretary = false, working = 0, onworking, machine = '', ready = false, status = '', reconnecting = false, connected = false, onmachine, onmenu, onsettings, oncall, calling = false, ontodo, onnotes, notesCount = 0 } = $props();
  const plural = new Intl.PluralRules('ru');
  const agents = {one:'агент', few:'агента', many:'агентов'};
  const showWorking = $derived(secretary && working > 0 && onworking);
</script>

<header class="flex items-center gap-0 min-[380px]:gap-1 sm:gap-2 border-b border-neutral-900 px-1 min-[380px]:px-2 py-1.5">
  <button class="icon-btn relative" aria-label="Список сессий" onclick={onmenu}>
    <Icon name="menu" />
    {#if unread > 0}
      <span class="absolute right-0 top-0 rounded-full bg-white px-1 text-[10px] font-semibold leading-4 text-black" title="Непрочитанные ответы: {unread}">{unread > 99 ? '99+' : unread}</span>
    {/if}
  </button>
  <div class="min-w-0 flex-1 min-[350px]:px-1 text-[11px] min-[380px]:text-xs">
    <div class="flex items-center gap-1 min-[350px]:gap-2">
      <h1 class="truncate text-xs min-[350px]:text-sm font-medium text-neutral-100">{title}</h1>
      {#if !machine}
        <span role="status" aria-label={connected ? 'Связь с Host установлена' : 'Нет связи с Host'}
          title={reconnecting ? 'Переподключение…' : undefined}
          class="flex shrink-0 items-center gap-1 whitespace-nowrap {connected ? 'text-neutral-400' : 'text-amber-400'}">
          <span aria-hidden="true" class="signal size-1.5 rounded-full {connected ? 'bg-green-500' : 'bg-amber-400'}"></span>
          {#if !connected}Нет связи
          {:else if secretary}На связи
          {:else}{({idle:'На связи', running:'Работаю…', stopped:'Остановлено', interrupted:'Прервано'})[status] ?? status}{/if}
        </span>
      {:else if ready && status === 'running'}
        <span class="shrink-0">Работает</span>
      {/if}
    </div>
    {#if machine || showWorking}
      <div class="flex items-center gap-1 whitespace-nowrap">
        {#if machine}
          <span role="status" aria-label={connected ? 'Связь с Host установлена' : 'Нет связи с Host'}
            class="truncate {ready ? 'text-green-400' : 'text-amber-400'}">{machine}{!connected ? ' · Нет связи с Host' : ''}</span>
        {/if}
        {#if showWorking}
          <button class="flex h-6 shrink-0 items-center gap-0.5 text-neutral-300 hover:text-white" aria-haspopup="dialog" onclick={onworking}>
            {working} {agents[plural.select(working)]}<Icon name="chevron" class="size-3.5" />
          </button>
        {/if}
      </div>
    {/if}
  </div>
  {#if onmachine}
    {@const warning = !connected || (machine && !ready)}
    <button class="icon-btn relative shrink-0" aria-label="Машина и папка" aria-haspopup="dialog"
      aria-description={machine || (connected ? 'Host · В сети' : 'Нет связи с Host')} title={machine || 'Host'} onclick={onmachine}>
      <Icon name={machine ? 'laptop' : 'monitor'} class="size-5 {warning ? 'text-amber-300' : machine ? 'text-emerald-400' : 'text-neutral-400'}" />
      {#if warning}<span aria-hidden="true" class="absolute right-0 top-0 rounded-full bg-amber-300 px-1 text-[10px] font-bold text-black">!</span>{/if}
    </button>
  {/if}
  <button class="grid size-9 shrink-0 cursor-pointer place-items-center rounded-lg bg-transparent text-neutral-300 hover:text-white focus-visible:outline-white" aria-label="Мои дела" aria-haspopup="dialog" onclick={ontodo}><Icon name="check" /></button>
  <button class="icon-btn relative" aria-label="Заметки: {notesCount}" onclick={onnotes}><Icon name="notes" /><span class="absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-neutral-100 px-1 text-[10px] font-semibold leading-none text-neutral-950">{notesCount}</span></button>
  <button class="icon-btn size-11 bg-neutral-800 text-white hover:bg-neutral-700 focus-visible:outline-white disabled:text-neutral-400" disabled={!oncall || !connected} aria-label={calling ? 'Вернуться к звонку' : 'Позвонить'} title={calling ? 'Вернуться к звонку' : 'Позвонить Secretary'} onclick={oncall}>
    <Icon name="phone" />
  </button>
  <button class="icon-btn" aria-label="Настройки сессии" onclick={onsettings}>
    <Icon name="more" />
  </button>
</header>
