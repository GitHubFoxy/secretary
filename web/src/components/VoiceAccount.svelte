<script>
  import { onMount } from 'svelte';

  let {realtime, callActive, onreload, changing = $bindable(false)} = $props();
  let account = $state(null);
  let error = $state('');
  let editing = $state(false);
  let loading = $state(false);
  let disposed = false;
  let input;

  function closeEditor() {
    if (input) input.value = '';
    editing = false;
  }

  onMount(() => {
    run('status');
    return () => { disposed = true; closeEditor(); changing = false; };
  });

  $effect(() => {
    if (callActive) closeEditor();
  });

  function run(action) {
    if (disposed || loading || (callActive && action !== 'status')) return;
    let key;
    if (action === 'connect') {
      key = input.value.trim();
      input.value = '';
      if (!key) {
        error = 'Введите API-ключ.';
        return;
      }
      if (!confirm(account.connected
        ? 'Заменить API-ключ OpenAI на Host? Следующие звонки через него будут оплачиваться по новому ключу.'
        : 'Сохранить API-ключ OpenAI на Host для звонков? Использование API оплачивается отдельно.')) return;
    }
    if (action === 'disconnect' && !confirm('Отключить ключ OpenAI API для звонков? Другие настройки Host сохранятся.')) return;
    error = '';
    editing = false;
    loading = true;
    changing = action !== 'status';
    finish(action, realtime.voiceAccount(action, key, account?.revision));
  }

  async function finish(action, pending) {
    try {
      const result = await pending;
      if (disposed) return;
      if (typeof result.connected !== 'boolean' || typeof result.revision !== 'string' || !Array.isArray(result.models)) throw Error();
      account = {connected:result.connected, revision:result.revision, count:result.models.length, models:result.models};
    } catch {
      if (disposed) return;
      // Provider errors can contain credentials. Re-read before allowing another change.
      account = null;
      error = action === 'status' ? 'Не удалось получить состояние OpenAI API.' : 'Не удалось подтвердить изменение. Проверьте состояние подключения.';
    } finally {
      if (!disposed) {
        loading = changing = false;
        if (action !== 'status') onreload();
      }
    }
  }
</script>

<section class="space-y-2 rounded-2xl border border-neutral-800 bg-neutral-900/50 p-3 text-sm text-neutral-200">
  <div class="flex flex-wrap items-center justify-between gap-1">
    <h3 class="font-medium">OpenAI API</h3>
    <span role="status" class="text-xs" class:text-emerald-300={account?.connected && !loading}>
      {loading ? 'Проверяем…' : account?.connected ? 'Ключ подключён' : account ? 'Ключ не подключён' : 'Статус неизвестен'}
    </span>
  </div>
  <div class="space-y-1 text-xs leading-5 text-neutral-400">
    <p>Ключ хранится в файле на Host. Его могут читать процессы с правами вашего пользователя. OpenAI API оплачивается отдельно от подписки ChatGPT.</p>
    <p>Другие подключения Host работают независимо.</p>
    {#if account?.connected && !account.models.includes('gpt-4o-mini-transcribe')}
      <p>Для Native через OpenAI нужна модель расшифровки gpt-4o-mini-transcribe.</p>
    {/if}
    {#if account?.connected}<p>Моделей по ключу OpenAI · {account.count}</p>{/if}
  </div>
  {#if error}<p role="alert" class="text-xs text-amber-200">{error}</p>{/if}
  {#if editing && !callActive}
    <label class="block">API-ключ OpenAI
      <input class="field mt-1" type="password" bind:this={input} autocomplete="off" autocapitalize="off" spellcheck="false" autocorrect="off" />
    </label>
    <div class="flex flex-wrap gap-1">
      <button class="btn" onclick={() => run('connect')}>{account.connected ? 'Заменить ключ' : 'Подключить'}</button>
      <button class="btn-ghost" onclick={() => { closeEditor(); error = ''; }}>Отмена</button>
    </div>
  {:else}
    <div class="flex flex-wrap gap-1">
      {#if account}
        <button class="btn" disabled={changing || callActive} onclick={() => editing = true}>{account.connected ? 'Сменить ключ' : 'Подключить OpenAI'}</button>
        <button class="btn-ghost disabled:opacity-40" disabled={changing || callActive} onclick={() => account.connected ? run('refresh') : onreload()}>Обновить модели</button>
        {#if account.connected}
          <button class="px-3 py-2 text-red-300 disabled:opacity-40" disabled={changing || callActive} onclick={() => run('disconnect')}>Отключить</button>
        {/if}
      {:else if !loading}
        <button class="btn-ghost" disabled={callActive} onclick={() => run('status')}>Проверить подключение</button>
      {/if}
    </div>
  {/if}
</section>
