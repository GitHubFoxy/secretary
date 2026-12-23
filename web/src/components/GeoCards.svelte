<script>
  import { getContext, onMount } from 'svelte';
  let { host } = $props();
  const hostFetch = getContext('hostFetch');
  let reminders = $state([]), devices = $state([]), error = $state(''), busy = $state(false);

  async function load(command) {
    if (busy) return;
    busy = true;
    try {
      const response = await hostFetch('/api/geo', command ? {
        method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(command)
      } : {cache:'no-store'});
      if (!response.ok) throw new Error();
      const snapshot = await response.json();
      if (snapshot.host !== host) throw new Error();
      reminders = snapshot.reminders;
      devices = snapshot.devices;
      error = '';
    } catch {
      error = 'Не удалось обновить напоминания';
    } finally { busy = false; }
  }
  onMount(() => { load(); });
</script>

{#each reminders as item (item.id)}
  <article class="mx-auto my-2 max-w-3xl rounded-2xl border border-neutral-800 bg-neutral-900 p-3 text-sm text-neutral-300 [overflow-wrap:anywhere]">
    <p class="text-xs text-emerald-300">При следующем возвращении домой · Один раз</p>
    <h3 class="my-1 text-base font-semibold text-white">{item.text}</h3>
    {#if !item.deviceId}
      <p>{devices.length ? 'Выбери телефон' : 'Открой приложение на Android с Google Play services.'}</p>
      {#each devices as device}
        <button disabled={busy} onclick={() => load({op:'assign',id:item.id,rev:item.rev,deviceId:device.deviceId})}>{device.name}</button>
      {/each}
    {:else}
      <p>{devices.find(d => d.deviceId === item.deviceId)?.name ?? 'Телефон недоступен'}</p>
      <p>Жду подтверждения телефона</p>
      {#if !item.placeVersion}
        <p>Открой приложение на телефоне, чтобы подтвердить дом.</p>
      {/if}
    {/if}
    {#if error}<p role="alert">{error}</p>{/if}
  </article>
{/each}

<style>
  button { margin: .4rem .4rem 0 0; padding: .55rem .8rem; border-radius: .75rem; background: #303030; color: white; }
  button:hover { background: #444; }
  button:disabled { opacity: .6; }
</style>
