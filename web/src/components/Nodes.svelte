<script>
  import MachineSetupHint from './MachineSetupHint.svelte';
  import Icon from './Icon.svelte';
  import { machineLabel, pairingOrigin } from '../nodes.js';

  let { nodes, revoked = [], phone, openPhone, request, onback, connected, onthread } = $props();
  const origin = pairingOrigin(location.origin);
  let name = $state(''), busy = $state(false), error = $state(''), pairing = $state(null);

  $effect(() => {
    if (!pairing) return;
    if (!connected) { pairing = null; return; }
    if (nodes.some(node => node.name === name.trim())) {
      pairing = null;
      name = '';
      return;
    }
    const timer = setTimeout(() => { pairing = null; error = 'Код истёк. Получите новый код.'; }, pairing.expiresAt - Date.now());
    return () => clearTimeout(timer);
  });

  async function manage(node) {
    if (busy || !connected) return;
    if (node && !confirm(`Отозвать доступ у «${node.name}»? Ожидающие задания будут отменены. Старые треды останутся только для чтения даже после повторного подключения.`)) return;
    busy = true;
    error = '';
    try {
      if (node) await request({type:'revokeNode', nodeId:node.id});
      else pairing = await request({type:'pairNode', name:name.trim()});
    } catch (e) { error = e.message; }
    finally { busy = false; }
  }
</script>

<div class="flex h-dvh flex-col bg-neutral-950 text-neutral-200">
  <header class="flex items-center gap-2 border-b border-neutral-900 px-2 py-2">
    <button class="icon-btn" aria-label="Назад" onclick={onback}><Icon name="back" /></button>
    <h1 class="text-sm font-medium">Устройства и подключения</h1>
  </header>
  <div class="mx-auto flex w-full max-w-xl flex-col gap-4 overflow-y-auto p-4 text-sm">
    {#if phone?.apk}
      <button onclick={openPhone} class="rounded-xl border border-neutral-800 bg-neutral-900 p-4 text-left">
        <strong>Этот телефон · Android</strong>
        <span class="mt-1 block text-xs text-neutral-300">{!connected ? 'Статус неизвестен' : phone.pending ? 'Ожидает подтверждения' : phone.active ? 'Управление активно' : 'Управление приложениями'} · Настроить</span>
      </button>
    {/if}
    <div>
      <h2 class="font-medium">Компьютеры</h2>
      <p class="mt-1 text-xs text-neutral-400">Windows, macOS и Linux · История чатов хранится на Host.</p>
    </div>
    {#if !connected}
      <p role="status" class="text-amber-300">Ждём список устройств от Host. Статус подключений неизвестен.</p>
    {/if}
    {#each nodes as node (node.id)}
      <div class="flex flex-wrap items-center gap-3 rounded-xl border border-neutral-800 bg-neutral-900/60 p-4">
        <div class="min-w-0 flex-1 break-words">
          <span aria-hidden="true" class="mr-1 inline-block size-2 rounded-full {connected && node.online ? 'bg-emerald-400' : 'bg-neutral-500'}"></span>
          <strong>{machineLabel(node.id, nodes, connected)}</strong>
          <p class="text-xs text-neutral-400">{({darwin:'macOS', win32:'Windows', linux:'Linux'})[node.platform] ?? node.platform} · {node.harnesses.join(', ') || 'Нет агентов'}</p>
          <code class="break-all text-xs text-neutral-500">{node.home}</code>
        </div>
        <button class="text-red-400 disabled:opacity-40" disabled={busy || !connected} onclick={() => manage(node)}>Отозвать</button>
        {#if node.harnesses.length}
          <button class="btn w-full break-all" disabled={!connected || busy} onclick={() => onthread(node.id)}>Создать тред на {node.name}</button>
        {:else}
          <MachineSetupHint online={connected && node.online} />
        {/if}
      </div>
    {/each}
    {#if revoked.length}
      <details class="rounded-xl border border-neutral-800 p-3">
        <summary class="cursor-pointer">Отозванные подключения · {revoked.length}</summary>
        <p class="my-2 text-xs text-neutral-400">Старые чаты доступны только для чтения. Повторное сопряжение создаёт новое подключение.</p>
        <ul>{#each revoked as device (device.id)}<li class="break-words">{device.name || 'Без названия'} · Доступ отозван</li>{/each}</ul>
      </details>
    {/if}
    {#if !origin}
      <p>Откройте Secretary по защищённому адресу Host (https://). Затем в списке сессий нажмите «Подключить машину».</p>
    {:else if connected && pairing}
      <div class="flex flex-col gap-3 rounded-xl bg-neutral-900 p-4">
        <p>На машине «{name.trim()}» с Bun откройте копию репозитория и выполните</p>
        <code class="select-all break-all">bun server/node-agent.ts pair {origin}</code>
        <details>
          <summary class="cursor-pointer">Подключаете эту машину заново?</summary>
          <p>Остановите старый агент. Чтобы заменить его привязку, вместо команды выше выполните</p>
          <code class="select-all break-all">bun server/node-agent.ts pair {origin} --replace</code>
          <p>Старые треды останутся только для чтения. После подключения создайте новый тред.</p>
        </details>
        <p>Вставьте одноразовый код в скрытый запрос до {new Date(pairing.expiresAt).toLocaleTimeString()}. Не добавляйте код в команду или URL.</p>
        <strong class="select-all break-all font-mono text-lg">{pairing.code}</strong>
        <p>Затем запустите агент</p>
        <code class="select-all break-all">bun server/node-agent.ts run</code>
        <button class="btn-ghost" onclick={() => { pairing = null; name = ''; }}>Скрыть код</button>
      </div>
    {:else}
      <form class="flex flex-col gap-3" onsubmit={e => { e.preventDefault(); manage(); }}>
        <p class="text-xs text-neutral-400">После сопряжения агент сможет выполнять задания в выбранной папке. Остановить агент можно на компьютере, отозвать доступ — здесь.</p>
        <label>Название машины<input class="field mt-2 w-full" required disabled={busy} bind:value={name} /></label>
        <button class="btn" disabled={!connected || busy || !name.trim()}>Подключить машину</button>
      </form>
    {/if}
    {#if error}<p role="alert" class="text-red-400">{error}</p>{/if}
  </div>
</div>
