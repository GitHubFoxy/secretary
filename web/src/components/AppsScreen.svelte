<script>
  import { getContext } from 'svelte';
  import Icon from './Icon.svelte';
  import AppCard from './AppCard.svelte';
  const apps = getContext('apps');
  let { onback } = $props();
  let missing = $state('');
</script>

<div class="flex h-dvh flex-col bg-neutral-950 text-neutral-200">
  <header class="flex items-center gap-2 border-b border-neutral-900 px-2 py-2">
    <button class="icon-btn" aria-label="Назад" onclick={onback}><Icon name="back" /></button>
    <h1 class="text-sm font-medium">Приложения</h1>
  </header>
  <div class="min-h-0 flex-1 overflow-y-auto p-4 text-sm">
    <h2 class="mb-3 text-neutral-400">Закреплённые на Host</h2>
    {#if missing}<p role="status">«{missing}» больше недоступно</p>{/if}
    {#if $apps.error}
      <button class="btn-ghost" onclick={apps.refresh}>Не удалось загрузить приложения. Повторить</button>
    {:else if !$apps.items}
      <p>Загрузка…</p>
    {:else}
      {#each $apps.items.filter(app => app.pinned) as app (app.id)}
        <AppCard preview={app} onmissing={() => (missing = app.name)} />
      {:else}
        <p>Здесь появятся приложения, которые вы закрепите в чате.</p>
      {/each}
    {/if}
  </div>
</div>
