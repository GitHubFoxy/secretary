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
  let alive = true, timer, pending, until = 0;

  function stop() {
    clearTimeout(timer);
    watching = false;
    step = '';
  }
  function cancelPending() {
    if (pending) {
      request({type:'cancelMacPermissions',target:pending},8000).catch(() => {});
      pending = undefined;
      busy = false;
    }
  }
  function cancel() {
    stop();
    cancelPending();
    access = null;
    error = 'Мастер остановлен. Уже открытый диалог закройте на Mac. Выданные права сохраняются.';
  }
  onDestroy(() => { alive = false; cancel(); });

  async function run(action) {
    if (busy || !alive) return;
    clearTimeout(timer);
    const requestId = pending = crypto.randomUUID();
    busy = true;
    error = '';
    if (action === 'next' && !watching) {
      watching = true;
      until = Date.now() + 120000;
    }
    try {
      const result = await request({type:'macPermissions',requestId,nodeId:node.id,session:node.macSession,action},65000);
      if (!alive || pending !== requestId) return;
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
      if (pending !== requestId) return;
      access = null;
      if (e.uncertain) cancelPending();
      error = e.uncertain ? e.message + '. Проверьте и закройте открытый диалог на Mac.' : e.message;
      stop();
    } finally {
      if (pending === requestId) { pending = undefined; busy = false; }
    }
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
  <p class="text-xs text-neutral-400"><strong class="text-amber-300">Права могут действовать для всего Terminal или Bun</strong> и других запущенных через них программ. Проверьте имя приложения на Mac. Если такой доступ слишком широк, откажитесь. Обычным задачам CLI он не нужен. Выданные права пропускаются.</p>
  <details class="text-xs text-neutral-400">
    <summary class="cursor-pointer">Браузер и ограничения Safari</summary>
    <p class="mt-2">Доступны только элементы, которые браузер показывает macOS. Мастер не проверяет содержимое вкладок. Автоматизация Safari и JavaScript из Apple Events требуют отдельных разрешений. Мастер их не запрашивает.</p>
  </details>
  <div role="status">
    {#if access}<p class="text-xs text-neutral-400">Отзыв вручную на Mac. Отключите переключатель в настройках macOS и вернитесь сюда. Отвязка машины этих прав не снимает.</p>{/if}
    {#if error}<p class="text-red-300">{error}</p>
    {:else if complete}Оба разрешения подтверждены для текущего процесса.
    {:else if watching}На Mac откройте «Конфиденциальность и безопасность»{step ? ' → ' + panes.find(([key]) => key === step)[1] : ''}. Если macOS попросит перезапустить приложение, сначала завершите активные задачи.
    {/if}
  </div>
  {#if watching}
    <button class="btn-ghost" onclick={cancel}>Остановить мастер</button>
  {:else if !complete}
    <button class="btn" disabled={busy} onclick={() => run('next')}>Дать все разрешения</button>
  {/if}
  <button class="text-teal-300 disabled:opacity-50" disabled={busy} onclick={() => run('check')}>{busy ? 'Проверяем…' : 'Проверить разрешения'}</button>
</section>
