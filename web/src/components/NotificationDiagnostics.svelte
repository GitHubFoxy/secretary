<script>
  let { load, cursor } = $props();
  let query = $state(null);
  const devices = {browser:'Браузер', android:'Android', host:'Host'};
  const reasons = {
    shown:'Показано', closed:'Закрыто', suppressed:'Показ подавлен',
    failed:'Ошибка', duplicate:'Повтор пропущен', sent:'Отправлено', cancelled:'Отменено'
  };
</script>

<div class="mt-1 border-t border-neutral-800 pt-1">
  <button type="button" class="min-h-8 cursor-pointer text-sky-300 hover:underline" onclick={() => query = load(cursor)}>
    {query ? 'Обновить историю уведомлений' : 'История уведомлений'}
  </button>
  {#if query}
    {#await query}
      <p role="status">Загружаю…</p>
    {:then events}
      <ul class="max-h-48 divide-y divide-neutral-800 overflow-y-auto overscroll-contain">
        {#each events as event}
          <li class="py-1 [overflow-wrap:anywhere]">
            {devices[event.device] ?? event.device} · {reasons[event.reason] ?? event.reason}
            <div class="text-neutral-400">{new Date(event.at).toLocaleString('ru-RU')} · {event.client}</div>
          </li>
        {:else}
          <li>Нет зарегистрированных событий.</li>
        {/each}
      </ul>
      <p class="mt-1 text-neutral-400">Доставка уведомления не подтверждена.</p>
    {:catch}
      <p role="alert">Не удалось загрузить историю уведомлений.</p>
    {/await}
  {/if}
</div>
