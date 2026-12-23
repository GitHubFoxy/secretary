<script>
  import { getContext } from 'svelte';
  const {state:geo, run} = getContext('geo');
  let { all = false } = $props();
  let editing = $state(null);
  const finished = ['cancelled','done','forgotten','posted'];
  const places = {
    home:{name:'дом', destination:'домой', inside:'дома', genitive:'дома'},
    office:{name:'офис', destination:'в офис', inside:'в офисе', genitive:'офиса'}
  };
  const status = {
    pending:'Жду подтверждения телефона',
    registered:'Телефон подтвердил регистрацию',
    unknown:'Пока не удалось определить, вышел ли ты из зоны. Первый приход можно пропустить.',
    missed:'Возможен пропущенный приход. Жду нового выхода.',
    paused:'Приостановлено',
    fired:'Возвращение отмечено',
    posted:'Уведомление отправлено',
    uncertain:'Доставка не подтверждена',
    done:'Готово',
    cancelled:'Отменено',
    forgotten:'Дом удалён'
  };

  function description(observed, place) {
    if (observed === 'wait_exit') return `Сейчас ты ${place.inside}. Напомню после выхода, когда вернёшься.`;
    if (observed === 'armed') return `Жду возвращения ${place.destination}`;
    return status[observed];
  }

  const pausedReasons = {
    limit:'На телефоне уже пять активных напоминаний.',
    registration:'Не удалось зарегистрировать геозону.',
    channel:'Канал уведомлений о напоминаниях отключён.',
    notifications:'Уведомления приложения отключены.',
    fine:'Нет доступа к точному местоположению.',
    background:'Нет доступа к местоположению в фоне.',
    location:'На телефоне отключена геолокация.',
    gms:'Сервисы Google Play недоступны.'
  };

  function pauseReason(reason, place) {
    if (reason === 'home' || reason === 'place') return `Точка ${place.genitive} пока не выбрана.`;
    return pausedReasons[reason] ?? 'Проверь настройки телефона.';
  }

  function awaitingRemoval(item) {
    return item.placeId === 'home' && item.desired === 'forget' && item.observed !== 'forgotten';
  }

  function forget(item) {
    const linked = geo.reminders.filter(r => r.placeId === 'home' && r.deviceId === item.deviceId && r.desired === 'active');
    const list = linked.map(r => '• ' + r.text).join('\n');
    if (confirm('Забыть дом на этом телефоне? Связанные напоминания будут отменены. История чата сохранится. Без связи удаление отложится.\n' + list))
      run({op:'forget',id:item.id,rev:item.rev});
  }
</script>

{#each geo.reminders.filter(r => all || awaitingRemoval(r) || !finished.includes(r.observed)) as item (item.id)}
  {@const place = places[item.placeId]}
  {@const editable = ['draft','active'].includes(item.desired) && !finished.includes(item.observed) && !['fired','uncertain'].includes(item.observed)}
  {@const pending = item.observed === 'pending'}
  {@const local = item.deviceId && item.deviceId === geo.deviceId}
  {@const open = action => run({action,id:item.id,rev:item.rev})}
  <article class="mx-auto my-2 max-w-3xl rounded-2xl border border-neutral-800 bg-neutral-900 p-3 text-sm text-neutral-300 [overflow-wrap:anywhere]">
    <p class="text-xs text-emerald-300">При следующем возвращении {place.destination} · Один раз</p>
    <h3 class="my-1 text-base font-semibold text-white">{item.text}</h3>
    {#if item.deviceId}
      <p class="text-neutral-400">{geo.devices.find(d => d.deviceId === item.deviceId)?.name ?? 'Телефон недоступен'}</p>
    {/if}
    {#if awaitingRemoval(item)}
      {#if !pending}<p>{description(item.observed, place)}</p>{/if}
      <p class="text-amber-300">Телефон ещё не подтвердил удаление дома</p>
    {:else if pending && item.desired === 'cancel'}
      <p>Жду подтверждения отмены</p>
    {:else if item.desired === 'draft'}
      {#if geo.devices.length}
        <p>Выбери телефон</p>
      {:else}
        <p>Где твой {place.name}?</p>
        <p>Открой приложение на Android с Google Play services.</p>
      {/if}
      {#each geo.devices as device}
        <button disabled={geo.busy} onclick={() => run({op:'assign',id:item.id,rev:item.rev,deviceId:device.deviceId})}>{device.name}</button>
      {/each}
    {:else}
      <p>{description(item.observed, place)}</p>
      {#if item.observed === 'paused' || (item.observed === 'fired' && item.reason)}
        <p class="text-amber-300">{pauseReason(item.reason, place)}</p>
      {/if}
      {#if editable && !item.placeVersion}
        {#if local}
          <p>Где твой {place.name}?</p>
          <button disabled={geo.busy} onclick={() => open('current')}>Я сейчас {place.inside}</button>
          <button disabled={geo.busy} onclick={() => open('map')}>Указать на карте</button>
        {:else}
          <p>Открой приложение на телефоне, чтобы подтвердить {place.name}.</p>
        {/if}
      {:else if editable && local && item.observed === 'unknown'}
        <button disabled={geo.busy} onclick={() => open('outside')}>Я уже вне {place.genitive}</button>
      {/if}
      {#if local && item.observed === 'paused' && !['home','place','limit'].includes(item.reason)}
        <button disabled={geo.busy} onclick={() => open('settings')}>Настройки</button>
      {/if}
    {/if}
    {#if pending && item.deviceId && (item.lastAckAt || ['cancel','forget'].includes(item.desired))}
      <p class="text-amber-300">Телефон ещё может показать прежнее напоминание.</p>
    {/if}
    {#if editable}
      {#if editing?.id === item.id}
        <form onsubmit={event => {
          event.preventDefault();
          run({op:'edit',...editing,text:editing.text.trim()});
          editing = null;
        }}>
          <input maxlength="500" class="mt-2 w-full rounded-lg bg-neutral-800 p-2" aria-label="Текст напоминания" bind:value={editing.text} />
          <button disabled={geo.busy || !editing.text.trim()}>Сохранить</button>
          <button type="button" onclick={() => editing = null}>Назад</button>
        </form>
      {:else}
        <button onclick={() => editing = {id:item.id,rev:item.rev,text:item.text}}>Изменить</button>
      {/if}
    {/if}
    {#if (editable && editing?.id !== item.id) || (item.desired === 'complete' && item.observed === 'fired')}
      <button disabled={geo.busy} onclick={() => local ? open('cancel') : run({op:'cancel',id:item.id,rev:item.rev})}>Отменить</button>
    {/if}
    <details class="mt-2 text-xs text-neutral-400">
      <summary class="cursor-pointer">Подробнее</summary>
      <p>Радиус 150 м. Сигналы проверяет телефон. Уведомление может задержаться на несколько минут.</p>
      <p>Без связи телефон не узнает об отмене или отзыве доступа до синхронизации.</p>
      <p>Последнее подтверждение: {item.lastAckAt ? new Date(item.lastAckAt).toLocaleString('ru-RU') : 'пока нет'}</p>
      {#if item.reason}<p>Код причины: {item.reason}</p>{/if}
      {#if item.placeId === 'home' && item.deviceId && item.desired !== 'forget'}
        <button disabled={geo.busy} onclick={() => forget(item)}>Забыть дом</button>
      {/if}
    </details>
    {#if geo.error}<p role="alert">{geo.error}</p>{/if}
  </article>
{/each}

<style>
  button { margin: .4rem .4rem 0 0; padding: .55rem .8rem; border-radius: .75rem; background: #303030; color: white; }
  button:hover { background: #444; }
  button:disabled { opacity: .6; }
</style>
