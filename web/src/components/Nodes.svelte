<script>
  import BackgroundCompute from './BackgroundCompute.svelte';
  import MachineSetupHint from './MachineSetupHint.svelte';
  import Icon from './Icon.svelte';
  import { isVMDisabling, machineLabel, pairingOrigin } from '../nodes.js';

  let { nodes, request, onback, connected, onthread } = $props();
  const origin = pairingOrigin(location.origin);
  let name = $state(''), busy = $state(false), error = $state(''), pairing = $state(null);

  $effect(() => {
    if (!pairing) return;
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
    <h1 class="text-sm font-medium">Машины</h1>
  </header>
  <div class="mx-auto flex w-full max-w-xl flex-col gap-4 overflow-y-auto p-4 text-sm">
    <p class="text-neutral-400">Подключите компьютер и создайте для него тред. Машина и папка закрепятся за тредом. История останется на Host.</p>
    {#each nodes as node (node.id)}
      <div class="flex flex-wrap items-center gap-3 rounded-xl border border-neutral-800 p-3">
        <div class="min-w-0 flex-1 break-words">
          <strong>{machineLabel(node.id, nodes, connected)}</strong>
          <p class="text-xs text-neutral-400">{node.platform} · {node.harnesses.join(', ') || 'Нет агентов'}</p>
          <code class="break-all text-xs text-neutral-500">{node.home}</code>
        </div>
        {#if node.parentNodeId}
          {#if node.vmState !== 'stopping'}
            <p class="w-full text-xs text-neutral-400">Запустится автоматически, когда поступит задача и компьютер будет в сети. Выключится через 10 минут простоя.</p>
          {/if}
        {:else}
          <button class="text-red-400 disabled:opacity-40" disabled={busy || !connected} onclick={() => manage(node)}>Отозвать</button>
        {/if}
        {#if node.harnesses.length}
          <button class="btn w-full break-all" disabled={!connected || busy || isVMDisabling(node)} onclick={() => onthread(node.id)}>Создать тред на {node.name}</button>
        {:else if !node.parentNodeId}
          <MachineSetupHint online={connected && node.online} />
        {/if}
        {#if !node.parentNodeId && node.vmState && (node.vmState === 'stopping' || node.harnesses.includes('codex'))}
          <BackgroundCompute {node} {request} {connected} />
        {/if}
      </div>
    {/each}
    {#if !origin}
      <p>Откройте Secretary по защищённому адресу Host (https://). Затем в списке сессий нажмите «Подключить машину».</p>
    {:else if pairing}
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
        <label>Название машины<input class="field mt-2 w-full" required disabled={busy} bind:value={name} /></label>
        <button class="btn" disabled={!connected || busy || !name.trim()}>Подключить машину</button>
      </form>
    {/if}
    {#if error}<p role="alert" class="text-red-400">{error}</p>{/if}
  </div>
</div>
