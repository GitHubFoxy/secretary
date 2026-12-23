<script>
  import { getContext } from 'svelte';
  const {state, run} = getContext('geo');
  const status = {
    pending:'Жду подтверждения телефона',
    registered:'Телефон подтвердил регистрацию',
    wait_exit:'Сейчас ты дома. Напомню после выхода, когда вернёшься.',
    unknown:'Пока не удалось определить, вышел ли ты из зоны. Первый приход можно пропустить.',
    armed:'Жду возвращения домой',
    missed:'Возможен пропущенный приход. Жду нового выхода.',
    paused:'Приостановлено',
    fired:'Возвращение отмечено',
    posted:'Уведомление отправлено',
    uncertain:'Доставка не подтверждена',
    done:'Готово',
    cancelled:'Отменено',
    forgotten:'Дом удалён'
  };
</script>

{#each state.reminders as item (item.id)}
  {@const local = item.deviceId && item.deviceId === state.deviceId}
  {@const open = action => run({action,id:item.id,rev:item.rev})}
  <article class="mx-auto my-2 max-w-3xl rounded-2xl border border-neutral-800 bg-neutral-900 p-3 text-sm text-neutral-300 [overflow-wrap:anywhere]">
    <p class="text-xs text-emerald-300">При следующем возвращении домой · Один раз</p>
    <h3 class="my-1 text-base font-semibold text-white">{item.text}</h3>
    {#if !item.deviceId}
      <p>{state.devices.length ? 'Выбери телефон' : 'Открой приложение на Android с Google Play services.'}</p>
      {#each state.devices as device}
        <button disabled={state.busy} onclick={() => run({op:'assign',id:item.id,rev:item.rev,deviceId:device.deviceId})}>{device.name}</button>
      {/each}
    {:else}
      <p>{state.devices.find(d => d.deviceId === item.deviceId)?.name ?? 'Телефон недоступен'}</p>
      <p>{status[item.observed]}</p>
      {#if !item.placeVersion}
        {#if local}
          <p>Где твой дом?</p>
          <button disabled={state.busy} onclick={() => open('current')}>Я сейчас дома</button>
          <button disabled={state.busy} onclick={() => open('map')}>Указать на карте</button>
        {:else}
          <p>Открой приложение на телефоне, чтобы подтвердить дом.</p>
        {/if}
      {:else if local && item.observed === 'unknown'}
        <button disabled={state.busy} onclick={() => open('outside')}>Я уже вне дома</button>
      {/if}
      {#if local && item.observed === 'paused'}
        <button disabled={state.busy} onclick={() => open('settings')}>Настройки</button>
      {/if}
    {/if}
    {#if state.error}<p role="alert">{state.error}</p>{/if}
  </article>
{/each}

<style>
  button { margin: .4rem .4rem 0 0; padding: .55rem .8rem; border-radius: .75rem; background: #303030; color: white; }
  button:hover { background: #444; }
  button:disabled { opacity: .6; }
</style>
