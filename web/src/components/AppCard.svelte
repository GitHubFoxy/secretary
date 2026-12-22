<script>
  import { getContext } from 'svelte';
  const apps = getContext('apps');
  let { preview, onmissing } = $props();
  let app = $derived($apps.items?.find(item => item.id === preview.id));
  let busy = $state(false), error = $state(false);
  const warning = 'Любой, у кого есть ссылка, может открыть приложение. Пока оно закреплено, срок не ограничен. После открепления ссылка действует ещё 24 часа.';

  async function toggle() {
    if (!app.pinned && !confirm(`Закрепить «${app.name}»?\n${warning}`)) return;
    busy = true;
    error = false;
    try {
      if (!await apps.setPinned(app.id, !app.pinned)) onmissing?.();
    } catch {
      error = true;
    } finally {
      busy = false;
    }
  }
</script>

<div class="mb-3 flex flex-col items-start gap-2 rounded-lg bg-neutral-800 p-3 text-sm text-neutral-100">
  <strong class="break-all">{app?.name ?? preview.name}</strong>
  {#if $apps.error}
    <button class="btn-ghost" onclick={apps.refresh}>Не удалось проверить доступность. Повторить</button>
  {:else if !$apps.items}
    <span>Проверяем доступность…</span>
  {:else if !app || app.available === false || (app.expires_at && Date.parse(app.expires_at) <= Date.now())}
    <span>Приложение недоступно</span>
    {#if app?.pinned}<button class="btn-ghost" disabled={busy} onclick={toggle}>Открепить</button>{/if}
  {:else}
    <span class="text-neutral-300">{app.pinned ? warning : 'Доступно любому по ссылке до ' + new Date(app.expires_at).toLocaleString('ru-RU')}</span>
    <div class="flex flex-wrap gap-2">
      <a class="rounded-lg bg-neutral-700 px-3 py-2 hover:bg-neutral-600" href={app.url} target="_blank" rel="noopener noreferrer">Открыть</a>
      <button class="btn-ghost" disabled={busy} onclick={toggle}>{app.pinned ? 'Открепить' : 'Закрепить'}</button>
    </div>
  {/if}
  {#if error}<span role="alert">Не удалось изменить закрепление</span>{/if}
</div>
