<script>
  import Icon from './Icon.svelte';
  import { messengerLabels, topBarStatus } from '../top-bar-status.js';
  let { experimentalMode = false, sessionsReceived = false, unread = 0, title, secretary = false, working = 0, onworking, machine = '', ready = false, status = '', reconnecting = false, connected = false, onmachine, onschedules, onmenu, onsettings, oncall, calling = false, ontodo, onnotes, notesCount = 0 } = $props();
  const indicator = $derived(topBarStatus({ secretary, status, connected, experimentalMode, sessionsReceived }));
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
      <h1 aria-label={title} class="truncate text-xs min-[350px]:text-sm font-medium text-neutral-100">
        {#if onmachine && !machine}
          <button class="flex h-8 max-w-full items-center gap-1" aria-label="Машина и папка" aria-haspopup="dialog"
            aria-description={connected ? 'Host · В сети' : 'Нет связи с Host'} title="Host · Машина и папка" onclick={onmachine}>
            <span class="truncate">{title}</span><Icon name="chevron" class="size-3 shrink-0 text-neutral-400" />
          </button>
        {:else}
          {title}
        {/if}
      </h1>
      {#if !machine}
        <span role="status" aria-label={indicator.pulse ? indicator.label : connected ? 'Связь с Host установлена' : 'Нет связи с Host'}
          title={reconnecting ? 'Переподключение…' : undefined}
          class="flex shrink-0 items-center gap-1 whitespace-nowrap {connected ? 'text-neutral-400' : 'text-amber-400'}">
          <span aria-hidden="true" class="signal size-1.5 rounded-full {connected ? 'bg-green-500' : 'bg-amber-400'}"></span>
          <span class="grid">
            {#if secretary && experimentalMode}
              {#each messengerLabels as label}
                <span aria-hidden="true" class="reserve invisible col-start-1 row-start-1" data-label={label}></span>
              {/each}
            {/if}
            <span class="col-start-1 row-start-1" class:pulse={indicator.pulse}>{indicator.label}</span>
          </span>
        </span>
      {:else if ready && status === 'running'}
        <span class="shrink-0">Работает</span>
      {/if}
    </div>
    {#if machine || showWorking}
      <div class="flex items-center gap-1 whitespace-nowrap">
        {#if machine}
          <button class="flex h-6 min-w-0 items-center gap-1 {ready ? 'text-green-400' : 'text-amber-400'}"
            aria-label="Машина и папка" aria-haspopup="dialog" aria-description={machine} title={machine} onclick={onmachine}>
            <Icon name="laptop" class="size-4 shrink-0" />
            <span role="status" aria-label={connected ? 'Связь с Host установлена' : 'Нет связи с Host'}
              class="truncate">{machine}{!connected ? ' · Нет связи с Host' : ''}</span>
            {#if !ready}<span aria-hidden="true" class="font-bold">!</span>{/if}
          </button>
        {/if}
        {#if showWorking}
          <button class="flex h-6 shrink-0 items-center gap-0.5 text-neutral-300 hover:text-white" aria-haspopup="dialog" onclick={onworking}>
            {working} {agents[plural.select(working)]}<Icon name="chevron" class="size-3.5" />
          </button>
        {/if}
      </div>
    {/if}
  </div>
  {#if onschedules}
    <button class="icon-btn shrink-0" aria-label="Расписания" title="Расписания" onclick={onschedules}>
      <Icon name="clock" />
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

<style>
  @media (max-width: 359px) {
    header > button { width: 30px; }
  }
  .reserve::before { content: attr(data-label); }
  @media (prefers-reduced-motion: no-preference) {
    .pulse { animation: working 1.8s ease-in-out infinite; }
  }
  @keyframes working {
    0%, 100% { opacity: 1; }
    50% { opacity: .45; }
  }
</style>
