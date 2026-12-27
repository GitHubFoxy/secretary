<script>
  import { onMount } from 'svelte';

  import { providers } from '../call-route.js';
  let {provider, realtime, callActive, onreload, changing = $bindable(false)} = $props();
  const title = $derived(providers[provider]);
  const livekit = $derived(provider === 'livekit');
  let secretInput = $state();
  let account = $state(null);
  let error = $state('');
  let editing = $state(false);
  let loading = $state(false);
  let disposed = false;
  let input = $state();

  function closeEditor() {
    if (input) input.value = '';
    if (secretInput) secretInput.value = '';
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
    let key, secret;
    if (action === 'connect') {
      key = input.value.trim();
      input.value = '';
      if (livekit) {
        secret = secretInput.value.trim();
        secretInput.value = '';
      }
      if (!key || (livekit && !secret)) {
        error = livekit ? 'Введите API Key и API Secret.' : 'Введите API-ключ.';
        return;
      }
      const actionLabel = account.configured ? 'Заменить' : 'Сохранить';
      if (!confirm(`${actionLabel} данные ${title} на Host? Звонки оплачиваются по тарифу провайдера.`)) return;
    }
    if (action === 'disconnect' && !confirm(`Отключить ${title} для звонков? Другие настройки Host сохранятся.`)) return;
    error = '';
    editing = false;
    loading = true;
    changing = action !== 'status';
    finish(action, realtime.voiceAccount(action, key, account?.revision, provider, secret));
  }

  async function finish(action, pending) {
    try {
      const result = await pending;
      if (disposed) return;
      if (typeof result.connected !== 'boolean' || typeof result.revision !== 'string' || !Array.isArray(result.models)) throw Error();
      account = {configured:result.configured ?? result.connected, revision:result.revision, count:result.models.length, models:result.models};
    } catch {
      if (disposed) return;
      // Provider errors can contain credentials. Re-read before allowing another change.
      account = null;
      error = action === 'status' ? `Не удалось получить состояние ${title}.` : 'Не удалось подтвердить изменение. Проверьте состояние подключения.';
    } finally {
      if (!disposed) {
        loading = changing = false;
        if (action !== 'status') onreload();
      }
    }
  }
</script>

<section class="space-y-2 px-3 pb-3 text-sm text-neutral-200">
  <p role="status" class="text-xs text-neutral-300">
    {#if loading}Загрузка…
    {:else if !account}Статус неизвестен
    {:else if !account.configured}Ключ не добавлен
    {:else if livekit}Данные сохранены
    {:else}Ключ подключён · Моделей {account.count}{/if}
  </p>
  <div class="space-y-1 text-xs leading-5 text-neutral-400">
    <p>Данные хранятся в файле на Host. Их могут читать процессы с правами вашего пользователя.</p>
    {#if livekit}
      <p class="text-amber-200">Каталог из SDK. Доступ проверяется при звонке или платном прослушивании.</p>
    {:else if provider === 'openai'}
      <p>API оплачивается отдельно от подписки ChatGPT.</p>
      {#if account?.configured && !account.models.includes('gpt-4o-mini-transcribe')}
        <p>Для Native нужна расшифровка gpt-4o-mini-transcribe.</p>
      {/if}
    {:else}
      <p>Звонки расходуют квоту Groq.</p>
    {/if}
  </div>
  {#if error}<p role="alert" class="text-xs text-amber-200">{error}</p>{/if}
  {#if editing && !callActive}
    <label class="block">{livekit ? 'API Key' : 'API-ключ ' + title}
      <input class="field mt-1" type="password" bind:this={input} autocomplete="off" autocapitalize="off" spellcheck="false" autocorrect="off" />
    </label>
    {#if livekit}
      <label class="block">API Secret
        <input class="field mt-1" type="password" bind:this={secretInput} autocomplete="off" autocapitalize="off" spellcheck="false" autocorrect="off" />
      </label>
    {/if}
    <div class="flex flex-wrap gap-1">
      <button class="btn" onclick={() => run('connect')}>{account.configured ? 'Заменить ключ' : 'Сохранить'}</button>
      <button class="btn-ghost" onclick={() => { closeEditor(); error = ''; }}>Отмена</button>
    </div>
  {:else}
    <div class="flex flex-wrap gap-1">
      {#if account}
        <button class="btn" disabled={changing || callActive} onclick={() => editing = true}>{account.configured ? 'Сменить ключ' : 'Добавить ключ'}</button>
        <button class="btn-ghost disabled:opacity-40" disabled={changing || callActive} onclick={() => account.configured ? run('refresh') : onreload()}>Обновить модели</button>
        {#if account.configured}
          <button class="px-3 py-2 text-red-300 disabled:opacity-40" disabled={changing || callActive} onclick={() => run('disconnect')}>Отключить</button>
        {/if}
      {:else if !loading}
        <button class="btn-ghost" disabled={callActive} onclick={() => run('status')}>Проверить подключение</button>
      {/if}
    </div>
  {/if}
</section>
