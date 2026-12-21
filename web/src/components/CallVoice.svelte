<script>
  import { onMount } from 'svelte';
  let {connected} = $props();
  const fields = [
    {key:'asr', label:'Распознавание', path:'/settings/voice', field:'model'},
    {key:'tts', label:'Озвучка', path:'/settings/tts', field:'engine'},
  ];
  let stack = $state(), pending = $state(false), error = $state('');

  async function load() {
    pending = true;
    error = '';
    try {
      const response = await fetch('/voice/options', {signal:AbortSignal.timeout(15000)});
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (!fields.every(({key}) => Array.isArray(data[key]?.options))) throw new Error();
      stack = data;
    } catch {
      error = 'Не удалось загрузить настройки речи.';
    } finally { pending = false; }
  }
  onMount(load);

  async function save({key, path, field}, select) {
    const id = select.value;
    select.value = stack[key].selected;
    pending = true;
    error = '';
    try {
      const signal = AbortSignal.timeout(15000);
      let response = await fetch(path, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({[field]:id}), signal});
      // На старых Host эти маршруты принимают только PUT с текстовым телом.
      if (response.status === 405) response = await fetch(path, {method:'PUT', body:id, signal});
      if (!response.ok) throw new Error();
      stack[key].selected = id;
    } catch {
      error = 'Смена настройки не подтверждена.';
    } finally { pending = false; }
  }
</script>

{#if stack}
  {#each fields as item}
    {@const group = stack[item.key]}
    {@const current = group.options.find(option => option.id === group.selected)}
    <label class="flex min-h-11 items-center gap-2 px-3">
      <span class="text-neutral-300">{item.label}</span>
      <select class="h-11 min-w-0 flex-1 truncate text-right disabled:opacity-70"
        class:text-amber-200={!current?.available}
        disabled={!connected || pending || !group.options.some(option => option.available)}
        value={group.selected} onchange={event => save(item, event.currentTarget)}>
        {#if !current}<option disabled value={group.selected}>Недоступно</option>{/if}
        {#each group.options as option}
          <option value={option.id} disabled={!option.available}>{option.available ? option.label : `Недоступно · ${option.label}`}</option>
        {/each}
      </select>
    </label>
  {/each}
{/if}
{#if pending}<p role="status" class="py-1">{stack ? 'Сохраняю…' : 'Загружаю настройки речи…'}</p>{/if}
{#if error}
  <p role="alert" class="px-2 text-amber-200"><span>{error}</span> <button class="min-h-11 underline" onclick={load}>Обновить</button></p>
{/if}
