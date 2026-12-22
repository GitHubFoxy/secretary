<script>
  import { onMount } from 'svelte';
  import { activeAsr, loadVoiceOptions } from '../call-voice.js';
  import { ordered } from './call-order.js';
  let {connected, onasr, visible, children, routeBusy, direct, saving = $bindable(false)} = $props();
  const fields = [
    {key:'asr', label:'Распознавание', path:'/settings/voice'},
    {key:'tts', label:'Озвучка', path:'/settings/tts'},
  ];
  let stack = $state(), pending = $state(false), error = $state('');

  async function load(ttsOnly = false) {
    pending = true;
    error = '';
    try {
      const data = await loadVoiceOptions();
      if (ttsOnly) {
        stack.tts = data.tts;
        return;
      }
      stack = data;
      onasr?.(activeAsr(data));
    } catch {
      error = 'Не удалось загрузить настройки речи.';
    } finally { pending = false; }
  }
  onMount(load);

  async function save({key, path}, select) {
    const id = select.value;
    const group = key === 'voice' ? stack.tts : stack[key];
    select.value = key === 'voice' ? group.voice : group.selected;
    if (!connected || pending) return;
    saving = pending = true;
    error = '';
    try {
      const response = await fetch(path, {method:'PUT', body:id, signal:AbortSignal.timeout(15000)});
      if (response.status !== 204) throw new Error();
      if (key === 'tts') {
        stack.tts = {selected:id, options:[]};
        await load(true);
        return;
      }
      if (key === 'voice') group.voice = id;
      else group.selected = id;
      if (key === 'asr') onasr?.(activeAsr(stack));
    } catch {
      error = 'Смена настройки не подтверждена.';
    } finally { saving = pending = false; }
  }
</script>

{#if !visible && saving}
  <p role="status" class="px-3 py-2">Сохраняю настройки речи…</p>
{:else if !visible && !direct && error}
  <p role="alert" class="px-3 py-2 text-neutral-200">{error}</p>
{/if}
{#if visible}
  <div class="divide-y divide-white/10 px-3 pb-1">
    {#each fields as item}
      {#if item.key === 'tts'}{@render children()}{/if}
      {#if stack}
        {@const group = stack[item.key]}
        {@const current = group.options.find(option => option.id === group.selected)}
        {@const disabled = !connected || pending || (routeBusy && item.key === 'tts')}
        <label>{item.label}
          <select class:text-neutral-200={!current?.available}
            disabled={disabled || !group.options.some(option => option.available)}
            value={group.selected} onchange={event => save(item, event.currentTarget)}>
            {#if !current}<option disabled value={group.selected}>Недоступно</option>{/if}
            {#each ordered(item.key, group.options) as option}
              <option value={option.id} disabled={!option.available}>{option.available ? option.label : `Недоступно · ${option.label}`}</option>
            {/each}
          </select>
        </label>
        {#if item.key === 'tts' && current?.voices}
          <label>Голос
            <select disabled={disabled || !current.available || !current.voices.length}
              value={group.voice} onchange={event => save({key:'voice', path:'/settings/tts-voice'}, event.currentTarget)}>
              {#if !current.voices.some(v => v.id === group.voice)}<option disabled value={group.voice}>Недоступен</option>{/if}
              {#each ordered('voice', current.voices) as v}<option value={v.id}>{v.label}</option>{/each}
            </select>
          </label>
        {/if}
      {/if}
    {/each}
    {#if pending}<p role="status" class="py-1">{stack ? 'Сохраняю…' : 'Загружаю настройки речи…'}</p>{/if}
    {#if error}
      <p role="alert" class="text-neutral-200">{error} <button class="min-h-11 underline" onclick={() => load()}>Обновить</button></p>
    {/if}
  </div>
{/if}
