<script>
  import {needsRostics, phoneLaunch, phoneTarget} from '../phone-request.js';
  import MenuScan from './MenuScan.svelte';
  import Icon from './Icon.svelte';

  let { phone, connected, onphone, onback } = $props();
  let scanning = $state(false);
  let edited = $state();
  let interrupted = $state();
  $effect(() => {
    if (interrupted && (!phone.scope || interrupted.scope !== phone.scope || interrupted.chat !== phone.chat))
      interrupted = undefined;
    if (!phone.ready && edited !== undefined) {
      if (!connected && phone.scope && phone.main && edited.trim())
        interrupted = {scope:phone.scope, chat:phone.chat, text:edited};
      edited = undefined;
    }
  });
  const request = $derived(edited ?? (phone.request || (phone.screenshot ? 'Сравни цены и купоны на острое с сырным соусом без наггетсов. Не оформляй заказ.' : '')));
  let all = $state(false);
  let remember = $state(false);
  let remote = $state(false);
  $effect(() => {
    if (!phone.apk && connected && phone.host) onphone('remote');
  });
  const available = $derived(!scanning && connected && phone.host && phone.apk && phone.eligible);
  const title = $derived(
    !connected ? 'Нет связи с Host'
    : !phone.host ? 'Обновите Host'
    : !phone.apk ? phone.remotePhone ? 'Телефон доступен с этого устройства' : 'Нет подключения для запросов с ПК'
    : phone.trusted ? 'Телефон подключён постоянно'
    : phone.restoring ? 'Восстанавливаем связь'
    : phone.remembered && !phone.pending ? 'Доступ сохранён, связь приостановлена'
    : phone.calling ? 'Управление недоступно во время звонка'
    : !phone.main ? 'Управление доступно в основном чате'
    : !phone.eligible ? 'Чат доступен только для чтения'
    : phone.pending ? 'Ждём подтверждения'
    : !phone.active ? 'Доступ выключен'
    : phone.legacy ? 'Включён режим жестов и Lab'
    : phone.ready ? 'Доступ включён'
    : 'Разрешение использовано'
  );
</script>

<div class="flex h-dvh flex-col bg-neutral-950 text-sm text-neutral-200" style:padding-bottom="var(--voice-preview-bottom, 0px)">
  <header class="flex shrink-0 items-center gap-2 border-b border-neutral-900 p-2">
    <button class="icon-btn" aria-label="Назад" onclick={onback}><Icon name="back" /></button>
    <h1 class="min-w-0 flex-1 font-medium text-neutral-100">Управление телефоном</h1>
    {#if phone.active || phone.pending || phone.remembered}
      <button class="min-h-11 rounded-xl bg-red-500/15 px-4 font-medium text-red-300" onclick={() => { interrupted = undefined; onphone('off'); }}>Стоп</button>
    {/if}
  </header>

  <div class="min-h-0 flex-1 overflow-y-auto">
    <div class="mx-auto flex max-w-lg flex-col gap-5 p-4 [overflow-wrap:anywhere]">
      <section class="rounded-2xl border border-neutral-800 bg-neutral-900/60 p-4">
        <div role="status">
          <h2 class="text-lg font-medium text-neutral-100">{title}</h2>
          {#if phone.status}<p class="mt-1 text-neutral-300">{phone.status}</p>{/if}
        </div>
        {#if phone.active || phone.pending || phone.remembered}
          <p class="mt-2 text-xs text-neutral-400">«Стоп» отзывает доступ и удаляет сохранённый выбор. Уже начатое действие может завершиться.</p>
        {/if}
        {#if !phone.main && !phone.calling && !phone.pending && !phone.active}
          <p class="mt-2 text-neutral-300">Черновик останется в этом чате. В основном чате вы сможете выбрать приложение и подтвердить доступ.</p>
          <button class="mt-3 min-h-12 w-full rounded-xl bg-teal-300 font-medium text-neutral-950 disabled:bg-neutral-800 disabled:text-neutral-400"
            disabled={!phone.canSwitch} onclick={() => onphone('main')}>Перейти в основной чат</button>
        {/if}
        <dl class="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 border-t border-neutral-800 pt-3 text-right text-xs">
          <dt class="text-left text-neutral-400">Связь с Host</dt>
          <dd class:text-teal-300={connected}>{connected ? 'Подключено' : 'Нет соединения'}</dd>
          <dt class="text-left text-neutral-400">Web</dt><dd>v3 · v4</dd>
          <dt class="text-left text-neutral-400">Host</dt>
          <dd>{!connected ? 'Нет данных' : phone.host ? 'Совместим' : 'Требуется обновление'}</dd>
          <dt class="text-left text-neutral-400">APK</dt>
          <dd>{!phone.apk ? 'Нет плагина · откройте или обновите приложение' : phone.allApk ? 'Выборочно и все приложения' : phone.active && !phone.legacy ? 'Выборочно' : 'Проверка при выборе приложений'}</dd>
        </dl>
      </section>

      {#if !phone.apk && phone.main}
        <p>На телефоне откройте «Управление телефоном», включите «Запомнить выбор» и отдельно разрешите запросы с других устройств.</p>
        <button class="min-h-12 rounded-xl bg-neutral-800" disabled={!connected} onclick={() => onphone('remote')}>Проверить подключение</button>
      {:else if phone.trusted}
        <p>Доступ до отзыва · {phone.remote ? 'со всех авторизованных устройств владельца' : 'только с этого телефона'}. Отправьте просьбу в основной чат, например «Посмотри цены в Rostic’s на телефоне».</p>
        <p>При блокировке телефона управление приостанавливается. Если Android остановил приложение, откройте Secretary после разблокировки.</p>
      {:else if phone.remembered && !phone.pending}
        <button class="min-h-12 rounded-xl bg-neutral-800" disabled={!connected} onclick={() => onphone('restore')}>Восстановить связь</button>
      {/if}

      {#if interrupted && phone.main}
        <section class="space-y-2 rounded-xl bg-neutral-900 p-3">
          <p>Связь прервалась. Просьба не отправлена. {phone.ready ? 'Проверьте адресата перед запуском.' : 'Для запуска снова подтвердите доступ.'}</p>
          <blockquote class="max-h-24 overflow-y-auto whitespace-pre-wrap">{interrupted.text}</blockquote>
          {#if phone.ready}
            <button class="min-h-11 px-2 text-teal-300" onclick={() => { edited = interrupted.text; interrupted = undefined; }}>Вставить в форму</button>
          {/if}
          <button class="min-h-11 px-2" onclick={() => interrupted = undefined}>Убрать</button>
        </section>
      {/if}

      {#if phone.frames && phone.eligible && !phone.remembered && !phone.pending && !phone.active}
        <section class="space-y-3 rounded-2xl bg-neutral-900 p-4">
          <h2 class="font-medium">Меню Rostic’s</h2>
          <p>Secretary может прокрутить меню. Перед отправкой каждого снимка вы увидите его на телефоне. Модель получит только одобренные кадры через Host. Провайдер может хранить их.</p>
          <button class="min-h-12 w-full rounded-xl bg-teal-300 font-medium text-neutral-950" disabled={!available} onclick={() => onphone('frames')}>Показать меню модели</button>
        </section>
      {/if}
      {#if !phone.frames && phone.menuReader && phone.eligible && !phone.remembered && !phone.pending && !phone.active}
        <MenuScan reader={phone.menuReader} bind:scanning />
      {/if}

      {#if phone.ready}
        <section class="space-y-3 rounded-2xl bg-neutral-900 p-4">
          <h2 class="font-medium">Secretary → {phoneTarget(phone, request)}</h2>
          <label class="block">Просьба
            <textarea class="mt-2 block w-full rounded-xl bg-neutral-950 p-3 text-base" rows="3"
              value={request} oninput={event => edited = event.currentTarget.value}
              placeholder="Например, посмотри цены и сравни купоны"></textarea>
          </label>
          {#if !phone.allApps && needsRostics(request, phone.apps)}
            <p>Нажмите «Стоп» и выберите Rostic’s.</p>
          {:else if phone.busy}
            <p>Дождитесь окончания работы в чате и уберите вложения.</p>
          {:else if !phoneLaunch(phone, request)}
            <p>Укажите, что сделать в приложении. Подтверждать доступ сообщением не нужно.</p>
          {/if}
          <button class="min-h-12 w-full rounded-xl bg-teal-300 font-medium text-neutral-950 disabled:bg-neutral-800 disabled:text-neutral-400"
            disabled={!available || !phoneLaunch(phone, request)} onclick={() => { onphone('launch', request); edited = interrupted = undefined; }}>Запустить на телефоне</button>
          <p class="text-xs text-neutral-400">Просьба появится в основном чате. Доступ на один запрос.</p>
        </section>
      {:else if phone.request && !phone.active}
        <section>
          <h2 class="mb-2 font-medium">Черновик в чате</h2>
          <blockquote class="max-h-28 overflow-y-auto border-l-2 border-teal-600 pl-3 whitespace-pre-wrap text-neutral-300">{phone.request}</blockquote>
          {#if !phone.allApps && needsRostics(phone.request, phone.apps)}
            <p class="mt-2 text-amber-200">Выберите официальный Rostic’s. Если его нет в списке или экран не распознан, проверить цены не получится.</p>
          {/if}
          <p class="mt-2 text-xs text-neutral-400">После выбора приложения проверьте просьбу и нажмите «Запустить на телефоне».</p>
        </section>
      {/if}

      {#if phone.active}
        <section>
          <h2 class="mb-2 font-medium">Разрешённые приложения</h2>
          {#if phone.allApps}
            <p class="text-teal-200">Все приложения, включая новые · один пакет на запрос</p>
          {:else}
          <ul class="flex flex-wrap gap-2">
            {#each phone.apps as app}
              <li class="rounded-xl bg-teal-500/10 px-3 py-2 text-teal-200">{app}</li>
            {:else}
              <li class="text-neutral-400">Список пуст</li>
            {/each}
          </ul>
          {/if}
        </section>
      {/if}

      {#if phone.apk && phone.eligible && !phone.remembered && !phone.active && !phone.pending}
        <section class="space-y-3">
          <h2 class="font-medium">Как включить доступ</h2>
          <ol class="list-decimal space-y-2 pl-5 text-neutral-300 marker:text-teal-300">
            <li>В настройках Android откройте «Специальные возможности» (Accessibility) и включите службу Secretary.</li>
            <li>Вернитесь сюда, выберите режим и подтвердите доступ на телефоне.</li>
          </ol>
          <label class="flex min-h-11 items-center justify-between gap-3 rounded-xl bg-neutral-900 px-3">
            Все приложения
            <input type="checkbox" role="switch" class="size-6 accent-teal-300" bind:checked={all}
              disabled={!available || !phone.allApk || !phone.allHost} />
          </label>
          {#if !phone.allHost || !phone.allApk}
            <p class="text-xs text-neutral-400">Для режима «Все приложения» обновите { !phone.allHost ? 'Host' : 'APK' }. Выборочный режим доступен с совместимым APK.</p>
          {/if}
          {#if phone.trustAvailable}
            <label class="flex min-h-12 items-center justify-between gap-3 rounded-xl bg-neutral-900 px-3">
              Запомнить выбор
              <input type="checkbox" class="size-6 accent-teal-300" bind:checked={remember} onchange={() => remote = false} disabled={!available} />
            </label>
            {#if remember}
              <p>Телефон будет подключаться автоматически до нажатия «Стоп». Без доступа к снимкам экрана.</p>
              <label class="flex min-h-12 items-center justify-between gap-3 rounded-xl bg-neutral-900 px-3">
                Разрешить запросы с ПК и других авторизованных устройств владельца
                <input type="checkbox" class="size-6 accent-teal-300" bind:checked={remote} disabled={!available} />
              </label>
            {/if}
          {/if}
          <p class="text-neutral-300">{all ? 'Любое приложение, включая новые установки. Один пакет на запрос. Список приложений не передаётся.' : 'Только выбранные приложения. Host получит имена пакетов.'} {remember && phone.trustAvailable ? 'До отзыва.' : 'На один запрос.'} Только безопасные элементы. Без паролей, оплаты и системных разрешений.</p>
          <button class="min-h-12 w-full rounded-xl bg-teal-300 font-medium text-neutral-950 disabled:bg-neutral-800 disabled:text-neutral-400"
            disabled={!available || (all && (!phone.allHost || !phone.allApk))} onclick={() => {
              const mode = all ? 'all' : 'apps';
              onphone(mode, remember && phone.trustAvailable ? {remember, remote} : undefined);
              all = remember = remote = false;
            }}>{all ? 'Подтвердить на телефоне' : 'Выбрать приложения'}</button>
        </section>
      {:else if phone.active && !phone.pending}
        <p class="text-neutral-400">Чтобы изменить список или выдать доступ заново, нажмите «Стоп», затем выберите приложения.</p>
      {/if}

      <button class="min-h-12 w-full rounded-xl border border-neutral-700 font-medium" onclick={() => onphone('chat')}>Вернуться в чат</button>
    </div>
  </div>
</div>
