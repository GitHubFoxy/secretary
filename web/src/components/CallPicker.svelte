<script>
  import Icon from './Icon.svelte';
  import { providers, billingSource, callName } from '../call-route.js';

  let { label, options, value, disabled, voice, onchoose } = $props();
  const description = $props.id();
  let dialog, search;
  let query = $state('');
  let provider = $state('');
  const current = $derived(options.find(item => item.id === value));
  const sources = $derived(Object.keys(providers).filter(source=>!['vercel','pag'].includes(source) || options.some(item=>billingSource(item.id)===source)));
  const results = $derived(options.filter(item => {
    const source = billingSource(item.id);
    return (voice || !provider || source === provider) &&
      (voice ? item.id : providers[source] + ' ' + callName(item) + ' ' + (item.name || '')).toLowerCase().includes(query.trim().toLowerCase());
  }));

  function open() {
    query = provider = '';
    dialog.showModal();
    if (matchMedia('(pointer: fine)').matches) search.focus();
  }

  $effect(() => {
    if (disabled || !options.length) dialog?.close();
  });
</script>

<button class="flex min-h-12 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left hover:bg-neutral-800 disabled:opacity-50"
  aria-haspopup="dialog" aria-label={label} aria-describedby={description} disabled={disabled || !options.length} onclick={open}>
  <span class="max-w-[42%] shrink-0 text-xs text-neutral-400">{label}</span>
  <span id={description} class="min-w-0 flex-1 text-right">
    {#if current && !voice}<span class="block truncate text-[11px] text-neutral-400">{providers[billingSource(value)]}</span>{/if}
    <span class="block [overflow-wrap:anywhere] text-sm leading-tight">{current ? callName(current) : 'Недоступно'}</span>
  </span>
  <Icon name="chevron" class="size-3.5 shrink-0 -rotate-90 text-neutral-500" />
</button>

<dialog bind:this={dialog} aria-label={label} class="m-auto w-[min(28rem,94vw)] rounded-2xl border border-neutral-800 bg-neutral-950 text-neutral-100 shadow-xl backdrop:bg-black/70">
  <div class="flex max-h-[88dvh] flex-col gap-3 p-3">
    <div class="flex items-center justify-between pl-1">
      <h3 class="font-medium">{label}</h3>
      <button aria-label="Закрыть" class="grid size-8 place-items-center rounded-full bg-neutral-800 text-lg" onclick={() => dialog.close()}>×</button>
    </div>
    <input bind:this={search} bind:value={query} class="field shrink-0" type="search" aria-label="Поиск" placeholder={voice ? 'Найти голос' : 'Найти модель или провайдера'} autocomplete="off" />
    {#if !voice}
      <div class="grid grid-cols-2 gap-1.5" role="group" aria-label="Провайдер">
        {#each sources as source}
          {@const count = options.filter(item => billingSource(item.id) === source).length}
          <button disabled={!count} aria-pressed={provider === source} onclick={() => provider = source === provider ? '' : source}
            class="flex min-h-11 items-center justify-between gap-1 rounded-xl border border-neutral-800 px-2 text-left text-xs hover:bg-neutral-900 aria-pressed:border-neutral-200 aria-pressed:bg-neutral-800 disabled:opacity-40">
            {providers[source]} <span class="text-neutral-400">{count}</span>
          </button>
        {/each}
      </div>
    {/if}
    {#if !voice && results.some(item => billingSource(item.id) === 'pag')}<p class="text-xs text-neutral-400">PAG на Host сохраняет запросы и ответы.</p>{/if}
    <div class="min-h-0 divide-y divide-neutral-800 overflow-y-auto rounded-xl bg-neutral-900">
      {#each results as item (item.id)}
        <button aria-pressed={value === item.id} class="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left hover:bg-neutral-800"
          onclick={() => { dialog.close(); onchoose(item.id); }}>
          <span class="min-w-0 flex-1 [overflow-wrap:anywhere]">
            {#if !voice}<span class="block text-xs text-neutral-400">{providers[billingSource(item.id)]}</span>{/if}
            {callName(item)}
          </span>
          {#if value === item.id}<Icon name="check" class="size-4 shrink-0 text-emerald-300" />{/if}
        </button>
      {:else}
        <p class="p-3 text-neutral-400">Нет совпадений</p>
      {/each}
    </div>
  </div>
</dialog>
