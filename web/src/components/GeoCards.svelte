<script>
  import { getContext } from 'svelte';
  const {state:geo, run} = getContext('geo');
  let { all = false } = $props();
  let editing = $state(null);
  let cancelling = $state(null);
  const finished = ['cancelled','done','forgotten','posted'];
  const items = $derived(geo.reminders.filter(r => all || awaitingRemoval(r) || !finished.includes(r.observed)));
  const places = {
    home:{name:'дом', destination:'домой', inside:'дома', genitive:'дома'},
    office:{name:'офис', destination:'в офис', inside:'в офисе', genitive:'офиса'}
  };
  const status = {
    pending:'Жду подтверждения телефона',
    registered:'Телефон подтвердил настройку зоны',
    unknown:'Выход не подтверждён. Первое возвращение можно пропустить.',
    missed:'Телефон мог пропустить возвращение. Жду следующего выхода.',
    paused:'Приостановлено',
    fired:'Возвращение отмечено',
    posted:'Уведомление отправлено',
    uncertain:'Доставка не подтверждена',
    done:'Готово',
    cancelled:'Отменено',
    forgotten:'Дом удалён'
  };

  function description(observed, place) {
    if (observed === 'wait_exit') return `Ты ${place.inside}. Напомню, когда выйдешь и вернёшься.`;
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

  const guidance = {
    fine:'Включи точное местоположение для Secretary.',
    background:'Выбери «Местоположение» → «Разрешить в любом режиме».',
    channel:'Включи канал напоминаний в настройках уведомлений.',
    notifications:'Разреши Secretary показывать уведомления.',
    location:'Включи геолокацию на телефоне.',
    limit:'Отмени одно из них, чтобы освободить место.',
    gms:'Проверь, что сервисы Google Play установлены и включены.'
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
      run({op:'forget',id:item.id,rev:item.rev,linked:linked.map(({id,rev})=>({id,rev}))});
  }
</script>

{#if all && items.length}
  <h2 class="mt-4 text-sm font-medium text-neutral-300">По возвращении</h2>
{/if}
{#if geo.error && (items.length || all)}
  <div class="warning mx-auto flex max-w-3xl items-center gap-2 text-sm" role="alert">
    <span class="flex-1">{geo.error}</span>
    <button disabled={geo.busy} onclick={() => run()}>Обновить</button>
  </div>
{/if}

{#each items as item (item.id)}
  {@const place = places[item.placeId]}
  {@const editable = ['draft','active'].includes(item.desired) && !finished.includes(item.observed) && !['fired','uncertain'].includes(item.observed)}
  {@const pending = item.observed === 'pending'}
  {@const local = item.deviceId && item.deviceId === geo.deviceId}
  {@const device = geo.devices.find(d => d.deviceId === item.deviceId)}
  {@const blocked = item.observed === 'paused' || (item.observed === 'fired' && item.reason)}
  {@const missing = editable && !item.placeVersion}
  {@const open = action => run({action,id:item.id,rev:item.rev})}
  {@const canCancel = editable || (item.desired === 'complete' && item.observed === 'fired')}
  <article class:attention={blocked || awaitingRemoval(item) || ['unknown','missed','uncertain'].includes(item.observed)}
    class:closed={finished.includes(item.observed) && !awaitingRemoval(item)}>
    <header>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.7"/>
      </svg>
      <span>{item.placeId === 'home' ? 'Домой' : 'В офис'} · {#if item.observed === 'paused'}<span>{status.paused}</span>{:else}Один раз{/if}</span>
      {#if item.deviceId}<span class="device">{device?.name ?? 'Телефон недоступен'}</span>{/if}
    </header>
    {#if editing?.id === item.id && editable && editing.rev === item.rev}
      <form onsubmit={event => {
        event.preventDefault();
        if (geo.busy || !editing.text.trim()) return;
        run({op:'edit',...editing,text:editing.text.trim()});
        editing = null;
      }}>
        <textarea rows="2" maxlength="500" aria-label="Текст напоминания" bind:value={editing.text}></textarea>
        <div class="choices">
          <button type="button" onclick={() => editing = null}>Назад</button>
          <button class="primary" disabled={geo.busy || !editing.text.trim()}>Сохранить</button>
        </div>
      </form>
    {:else}
      <h3>{item.text}</h3>
      {#if cancelling?.id === item.id && cancelling.rev === item.rev && canCancel && !local}
        <p>Отменить напоминание?</p>
        {#if item.deviceId}<p>Если телефон не в сети, отмена дойдёт после подключения.</p>{/if}
        <div class="choices">
          <button onclick={() => cancelling = null}>Оставить</button>
          <button class="danger" disabled={geo.busy} onclick={() => {
            run({op:'cancel',id:item.id,rev:item.rev});
            cancelling = null;
          }}>Да, отменить</button>
        </div>
      {:else}
        {#if awaitingRemoval(item)}
          {#if !pending}<p>{description(item.observed, place)}</p>{/if}
          <p class="notice">Телефон ещё не подтвердил удаление дома</p>
        {:else if pending && item.desired === 'cancel'}
          <p>Жду подтверждения отмены</p>
        {:else if item.desired === 'draft'}
          {#if geo.devices.length}
            <p>Выбери телефон</p>
            <div class="choices">
              {#each geo.devices as phone}
                <button disabled={geo.busy} onclick={() => run({op:'assign',id:item.id,rev:item.rev,deviceId:phone.deviceId})}>{phone.name}</button>
              {/each}
            </div>
          {:else}
            <p>Где твой {place.name}?</p>
            <p>Открой Secretary на Android с сервисами Google Play.</p>
          {/if}
        {:else}
          {#if blocked}
            {#if item.observed === 'fired'}<p class="notice">{description(item.observed, place)}</p>{/if}
            <p>{pauseReason(item.reason, place)}</p>
            {#if local && !['home','place','limit'].includes(item.reason)}
              <button class="primary" disabled={geo.busy} onclick={() => open('settings')}>Настройки телефона</button>
            {:else if !local && !missing && item.reason !== 'limit'}
              <p>Открой Secretary на выбранном телефоне.</p>
            {/if}
          {:else if !missing || !pending || !local}
            <p class="notice">{description(item.observed, place)}</p>
          {/if}
          {#if missing && (!blocked || ['home','place'].includes(item.reason))}
            {#if local}
              <p>Где твой {place.name}?</p>
              <div class="choices">
                <button class="primary" disabled={geo.busy} onclick={() => open('current')}>Я сейчас {place.inside}</button>
                <button disabled={geo.busy} onclick={() => open('map')}>Указать на карте</button>
              </div>
            {:else}
              <p>Открой приложение на телефоне, чтобы подтвердить {place.name}.</p>
            {/if}
          {:else if editable && local && item.observed === 'unknown'}
            <button disabled={geo.busy} onclick={() => open('outside')}>Я уже вне {place.genitive}</button>
          {/if}
        {/if}
        {#if pending && item.deviceId && (item.lastAckAt || ['cancel','forget'].includes(item.desired))}
          <p class="warning">Телефон ещё может показать прежнее напоминание.</p>
        {/if}
        <footer>
          {#if editable}
            <button disabled={geo.busy} onclick={() => {
              cancelling = null;
              editing = {id:item.id,rev:item.rev,text:item.text};
            }}>Изменить</button>
          {/if}
          {#if canCancel}
            <button class="danger" disabled={geo.busy} onclick={() => {
              if (local) return open('cancel');
              editing = null;
              cancelling = {id:item.id,rev:item.rev};
            }}>Отменить</button>
          {/if}
          <details>
            <summary>Подробнее</summary>
            {#if blocked && guidance[item.reason]}<p class="warning">{guidance[item.reason]}</p>{/if}
            <p>Один раз при возвращении {place.destination}. Радиус 150 м. Телефон проверяет возвращение. Уведомление может задержаться на несколько минут.</p>
            <p>Нужны уведомления и точное местоположение в фоне. Сервисы Google Play получат центр и радиус зоны, Host — текст и время события.</p>
            <p>Без связи телефон узнает об отмене или отзыве доступа только после синхронизации.</p>
            <p>Последнее подтверждение · {item.lastAckAt ? new Date(item.lastAckAt).toLocaleString('ru-RU') : 'пока нет'}</p>
            {#if item.reason}<p>Код причины · {item.reason}</p>{/if}
            {#if item.placeId === 'home' && item.deviceId && item.desired !== 'forget'}
              <button class="danger" disabled={geo.busy} onclick={() => forget(item)}>Забыть дом</button>
            {/if}
          </details>
        </footer>
      {/if}
    {/if}
  </article>
{/each}

<style>
  article {--accent:#92e5cc;max-width:48rem;margin:8px auto;padding:13px 14px 0;border:1px solid #303233;border-radius:20px;background:#191a1b;color:#cacbcc;overflow-wrap:anywhere;font-size:14px;line-height:1.4;overflow-anchor:none}
  .attention {--accent:#ffd18c}
  .closed {--accent:#aaa}
  header {display:flex;align-items:center;gap:6px;color:var(--accent);font-weight:500;font-size:12px}
  svg {width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.8}
  .device {margin-left:auto;color:#aaa;font-weight:400;max-width:45%;text-align:right}
  h3 {margin-top:5px;color:white;font-size:17px;line-height:1.25;font-weight:600;white-space:pre-wrap}
  p {margin-top:5px}
  .attention .notice,.warning {color:#ffd18c}
  .choices {display:flex;flex-wrap:wrap;gap:6px}
  .choices button {flex:1 1 105px;min-width:0;overflow-wrap:anywhere}
  .choices .primary {flex-basis:100px}
  @media(min-width:640px) {.choices button {flex:0 1 auto;padding-inline:20px}}
  button,summary {cursor:pointer;min-height:44px;font-weight:500;border-radius:12px}
  button {background:#323436;color:white;padding:7px 10px;margin-top:10px;font-size:13px}
  .primary {background:#aeefda;color:#102b24}
  .danger {color:#ffaca7}
  form,article > .choices:last-child {padding-bottom:12px}
  textarea {display:block;width:100%;margin-top:10px;padding:8px;background:#101112;border:1px solid #444;border-radius:10px;font-size:16px}
  footer {display:grid;grid-template-columns:1fr auto auto;gap:0 12px;margin-top:8px;border-top:1px solid #ffffff12}
  footer button,summary {margin:0;padding:0;background:transparent;font-size:13px;color:#ceced1}
  footer>button {grid-row:1;grid-column:2;align-self:start;z-index:1}
  footer>.danger {grid-column:3}
  details {grid-row:1;grid-column:1/-1;min-width:0;font-size:13px;color:#b5b5b7}
  details[open] {padding-bottom:8px}
  summary {width:max-content;display:flex;align-items:center;gap:5px;list-style:none}
  summary::after {content:'';width:6px;height:6px;transform:rotate(45deg);border:solid currentColor;border-width:0 1px 1px 0}
  details[open] summary::after {transform:rotate(225deg)}
  @media(max-height:650px) {
    article {padding:9px 11px 0;margin:5px auto;font-size:13px}
    h3 {font-size:16px}
    footer {margin-top:5px}
    button {margin-top:6px;padding-inline:6px}
  }
  @media(hover:hover) {button:hover,summary:hover {filter:brightness(1.15)}}
  button:disabled {opacity:.55;cursor:default}
</style>
