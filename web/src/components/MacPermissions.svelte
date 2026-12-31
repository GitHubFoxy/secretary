<script>
  import { onDestroy } from 'svelte';
  let { node, request } = $props();
  const panes = [
    ['accessibility','Универсальный доступ','Чтение элементов и управление окнами, включая интерфейс браузера.'],
    ['screen','Запись экрана','Визуальная проверка окон. Мастер не делает снимков.']
  ];
  let access = $state(null), busy = $state(false), error = $state('');
  let watching = $state(false), step = $state('');
  let complete = $derived(access?.accessibility && access?.screen);
  let alive = true, timer, until = 0;

  function stop() {
    clearTimeout(timer);
    watching = false;
    step = '';
  }
  onDestroy(() => { alive = false; stop(); });

  async function run(action) {
    if (busy || !alive) return;
    clearTimeout(timer);
    busy = true;
    error = '';
    if (action === 'next' && !watching) {
      watching = true;
      until = Date.now() + 120000;
    }
    try {
      const result = await request({type:'macPermissions',nodeId:node.id,session:node.macSession,action},65000);
      if (!alive) return;
      if (typeof result?.accessibility !== 'boolean' || typeof result.screen !== 'boolean') throw Error('Статус недоступен');
      access = result;
      if (!watching || complete || Date.now() >= until) return stop();
      // Advance once when macOS reports a grant. Never repeat a refused prompt.
      if (action === 'check' && step === 'accessibility' && access.accessibility && !access.screen) {
        step = 'screen';
        timer = setTimeout(() => run('next'), 0);
        return;
      }
      step = access.accessibility ? 'screen' : 'accessibility';
      timer = setTimeout(() => run('check'), 2500);
    } catch (e) {
      access = null;
      error = e.message;
      stop();
    } finally { busy = false; }
  }
  function refresh() {
    if (document.visibilityState === 'visible' && (access || watching)) run('check');
  }
</script>

<svelte:window onfocus={refresh}/>
<svelte:document onvisibilitychange={refresh}/>
<section aria-label="Разрешения macOS" class="grid w-full gap-3 border-t border-neutral-800 pt-3">
  <h2 class="font-medium">Разрешения macOS</h2>
  {#each panes as [key,title,description]}
    <div>
      <div class="flex flex-wrap justify-between gap-1">
        <span>{title}</span>
        <span class="text-xs text-neutral-400" class:text-teal-300={access?.[key]}>
          {access ? access[key] ? 'Разрешено' : 'Не подтверждено' : 'Не проверено'}
        </span>
      </div>
      <p class="text-xs text-neutral-400">{description}</p>
      {#if access}
        <button class="mt-1 text-xs text-teal-300 disabled:opacity-50" disabled={busy || watching}
          onclick={() => run(key)}>{access[key] ? 'Отозвать в настройках' : 'Открыть настройки'} · {title}</button>
      {/if}
    </div>
  {/each}
  <p class="text-xs text-neutral-400">Для терминала эти права не нужны. Они действуют шире одной вкладки. Подтвердите на Mac только приложение, из которого запущен Node. Уже выданные права пропускаются.</p>
  <details class="text-xs text-neutral-400">
    <summary class="cursor-pointer">Браузер и ограничения Safari</summary>
    <p class="mt-2">Доступны только элементы, которые браузер показывает macOS. Мастер не проверяет содержимое вкладок. Автоматизация Safari и JavaScript из Apple Events требуют отдельных разрешений. Мастер их не запрашивает.</p>
  </details>
  <div role="status">
    {#if error}<p class="text-red-300">{error}</p>
    {:else if complete}Оба разрешения подтверждены для Node.
    {:else if watching}На Mac откройте «Конфиденциальность и безопасность»{step ? ' → ' + panes.find(([key]) => key === step)[1] : ''}. Если macOS попросит перезапустить приложение, сначала завершите активные задачи.
    {:else if access}Для изменения или отзыва переключите доступ в настройках на Mac и вернитесь сюда.{/if}
  </div>
  {#if watching}
    <button class="btn-ghost" onclick={stop}>Остановить мастер</button>
  {:else if !complete}
    <button class="btn" disabled={busy} onclick={() => run('next')}>Дать все разрешения</button>
  {/if}
  <button class="text-teal-300 disabled:opacity-50" disabled={busy} onclick={() => run('check')}>{busy ? 'Проверяем…' : 'Проверить разрешения'}</button>
</section>
