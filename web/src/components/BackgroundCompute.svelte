<script>
  let { node, request, connected } = $props();
  let pending = $state(false), error = $state('');

  const stopFailed = $derived(node.vmState === 'stopping' && !!node.vmError);

  async function change(type) {
    if (pending || !connected || !node.online) return;
    pending = true;
    error = '';
    try {
      await request({type, nodeId:node.id});
    } catch (e) { error = e.message; }
    finally { pending = false; }
  }
</script>

<div class="flex w-full flex-col gap-2 border-t border-neutral-800 pt-3">
  {#if node.vmState === 'available'}
    <p class="text-xs leading-relaxed text-neutral-400">На компьютере установится отдельная Linux-машина для задач агентов. Она запускается сама и выключается через 10 минут простоя.</p>
  {:else if node.vmState === 'stopping'}
    <p role="status" class="text-sm text-neutral-300">
      {#if node.vmError}
        Не удалось отключить фоновую машину.
      {:else if !node.online}
        Повторим отключение, когда компьютер подключится.
      {:else}
        Ждём подтверждения отключения от Node с поддержкой фоновой работы.
      {/if}
      Новые задания не запускаются.
    </p>
  {:else if node.vmState === 'checking'}
    <p role="status" class="text-sm text-neutral-300">Проверяем состояние фоновой машины…</p>
  {:else if node.vmState === 'starting'}
    <p role="status" class="text-sm text-neutral-300">Запускаем фоновую машину… При первом запуске нужно скачать Linux.</p>
  {:else}
    <p class="text-xs text-neutral-400">При отключении фоновой работы файлы на диске машины сохранятся.</p>
  {/if}
  {#if error || node.vmState === 'error' || stopFailed}
    <p role="alert" class="break-words text-red-400">{error || node.vmError || 'Не удалось запустить фоновую машину.'}</p>
  {/if}
  {#if node.vmState === 'available' || node.vmState === 'error'}
    <button class="btn-ghost w-full border border-neutral-700 text-neutral-200 disabled:cursor-not-allowed disabled:opacity-40" disabled={pending || !connected || !node.online} onclick={() => change('enableVM')}>
      {node.vmState === 'error' ? 'Повторить запуск' : 'Разрешить фоновую работу'}
    </button>
  {/if}
  {#if ['running', 'stopped', 'error'].includes(node.vmState) || stopFailed}
    <button class="btn-ghost w-full disabled:cursor-not-allowed disabled:opacity-40" disabled={pending || !connected || !node.online} onclick={() => change('disableVM')}>
      {node.vmState === 'stopping' ? 'Повторить отключение' : 'Отключить фоновую работу'}
    </button>
  {/if}
</div>
