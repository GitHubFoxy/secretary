<script module>
  import { registerPlugin } from '@capacitor/core';
  const apk = registerPlugin('ApkUpdate');
</script>

<script>
  import Icon from './Icon.svelte';

  let { onback } = $props();
  let current = $state(null);
  let update = $state(null);
  let busy = $state(false);
  let message = $state('');

  async function load(check) {
    busy = true;
    update = null;
    message = '';
    try {
      current ??= await apk.current();
      if (!check) return;
      const result = await apk.check();
      if (result.available === false) message = 'Обновлений нет.';
      else if (result.available && result.sha256 && result.versionName && result.versionCode) update = result;
      else message = 'Не хватает данных об обновлении. Проверьте ещё раз.';
    } catch {
      message = current ? 'Не удалось проверить обновления. Попробуйте ещё раз.' : 'Не удалось узнать версию. Повторите проверку.';
    } finally {
      busy = false;
    }
  }

  async function install() {
    busy = true;
    message = 'Подготовка обновления…';
    try {
      const { status } = await apk.install({ sha256: update.sha256 });
      message = status === 'permission'
        ? 'Разрешите установку из этого источника в настройках Android. Вернитесь и снова нажмите «Установить».'
        : 'Открыт установщик Android. Если вы отменили установку, нажмите «Установить» ещё раз.';
    } catch {
      message = 'Не удалось запустить установку. Проверьте разрешение в настройках Android и попробуйте ещё раз.';
    } finally {
      busy = false;
    }
  }

  load(false);
</script>

<div class="flex h-dvh flex-col bg-neutral-950 text-sm text-neutral-200">
  <header class="flex items-center gap-2 border-b border-neutral-900 px-2 py-2">
    <button class="icon-btn" aria-label="Назад" onclick={onback}><Icon name="back" /></button>
    <h1 class="px-1 font-medium">Обновление приложения</h1>
  </header>
  <div class="flex flex-col gap-4 overflow-y-auto p-4">
    <dl class="divide-y divide-neutral-800 rounded-xl border border-neutral-800 bg-neutral-900/50">
      {#each [current, update] as version, i}
        {#if version}
          <div class="flex flex-wrap justify-between gap-2 p-3.5">
            <dt class="text-neutral-400">{i ? 'Доступная версия' : 'Текущая версия'}</dt>
            <dd>{version.versionName} (код {version.versionCode})</dd>
          </div>
        {/if}
      {/each}
    </dl>
    {#if update}
      <p class="text-neutral-400">Android попросит подтвердить установку. Если вы отмените её или запретите установку, текущая версия останется на устройстве.</p>
      <button class="btn" disabled={busy} onclick={install}>Установить</button>
    {/if}
    {#if message}<p role="status">{message}</p>{/if}
    <button class="min-h-11 cursor-pointer rounded-xl border border-neutral-700 disabled:opacity-50" disabled={busy} onclick={() => load(true)}>
      {busy && !update ? 'Проверка…' : 'Проверить обновления'}
    </button>
  </div>
</div>
