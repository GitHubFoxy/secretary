<script>
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';

  let { replyHost, request, onback } = $props();
  let data = $state(null);
  let busy = $state(false);
  let error = $state('');
  let status = $state('');
  let creating = $state(false);
  let confirming = $state(null);
  let id = $state(null);
  let key = $state('');
  let names = $state('');
  let zone = $state('');
  const labels = $derived(names.split('\n').map(s => s.trim()).filter(Boolean));

  onMount(() => {
    if (replyHost) run('knowledgeList');
  });

  async function run(type, fields = {}) {
    if (busy) return;
    busy = true;
    status = error = '';
    confirming = null;
    try {
      data = await request({type, replyHost, ...fields}, 15000);
      creating = false;
      if (type === 'knowledgeGrant') status = 'Разрешение выдано. Теперь поручите специалисту публикацию.';
      if (type === 'knowledgeRevoke') status = 'Разрешение отозвано.';
    } catch (e) {
      if (e.uncertain) creating = false;
      error = e.uncertain ? 'Нет подтверждения. Обновите список перед повтором.' : e.message;
    } finally {
      busy = false;
    }
  }

  function expiry(item) {
    const date = new Date(item.expires);
    try {
      return date.toLocaleString('ru-RU', {timeZone:item.zone, dateStyle:'short', timeStyle:'short'});
    } catch (error) {
      // The Host can have newer time zone data than a mobile WebView.
      if (!(error instanceof RangeError)) throw error;
      return date.toUTCString();
    }
  }

  function start() {
    id = data.specialists.length === 1 ? data.specialists[0].id : null;
    key = names = status = error = '';
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    confirming = null;
    creating = true;
  }

  function grant(event) {
    event.preventDefault();
    if (!id) return error = 'Выберите специалиста.';
    if (!labels.length || labels.length > 8) return error = 'Укажите от 1 до 8 названий.';
    if (!/^[a-z][a-z0-9_-]{0,47}$/.test(key.trim())) return error = 'Используйте только a–z, цифры, дефис и подчёркивание. Начните с буквы.';
    try { new Intl.DateTimeFormat('ru', {timeZone: zone.trim()}); }
    catch { return error = 'Укажите часовой пояс, например Asia/Krasnoyarsk.'; }
    run('knowledgeGrant', {epoch:data.epoch, id, key:key.trim(), zone:zone.trim(), labels});
  }
</script>

<div class="flex h-dvh flex-col bg-neutral-950 text-sm text-neutral-200" style:padding-bottom="var(--voice-preview-bottom, 0px)">
  <header class="flex items-center gap-2 border-b border-neutral-900 p-2">
    <button class="icon-btn" aria-label="Назад" onclick={() => {
      if (!creating) return onback();
      creating = false;
      error = '';
    }}><Icon name="back" /></button>
    <h1 class="flex-1 font-medium">{creating ? 'Новое разрешение' : 'Разрешения специалистов'}</h1>
    {#if replyHost && !creating}
      <button class="p-2 text-teal-300 disabled:opacity-40" disabled={busy} onclick={() => run('knowledgeList')}>Обновить</button>
    {/if}
  </header>
  {#if error}
    <p role="alert" class="px-4 pt-3 text-red-300 [overflow-wrap:anywhere]">{error}</p>
  {:else if status || busy}
    <p role="status" class="px-4 pt-3 text-teal-300">{busy ? 'Загрузка…' : status}</p>
  {/if}
  <div class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 [overflow-wrap:anywhere]">
    {#if !replyHost}
      <p role="status">Ждём подключения…</p>
    {:else if creating}
      <form class="flex flex-col gap-4" onsubmit={grant} autocomplete="off">
        <label>Специалист
          <select class="field mt-1" bind:value={id}>
            <option value={null} disabled>Выберите специалиста</option>
            {#each data.specialists as person}
              <option value={person.id}>{person.name} (№{person.id})</option>
            {/each}
          </select>
        </label>
        <label>Какие данные можно публиковать
          <textarea class="field mt-1" rows="3" placeholder={'Тренировка\nПлан тренировки'} bind:value={names}></textarea>
          <span class="text-xs text-neutral-400">От 1 до 8 коротких названий на русском языке, каждое с новой строки. Без вопросов.</span>
        </label>
        <label>Ключ публикации
          <input class="field mt-1" placeholder="training" autocapitalize="none" spellcheck="false" maxlength="48" bind:value={key} />
          <span class="text-xs text-neutral-400">До 48 знаков. Начните с буквы. Допустимы a–z, цифры, дефис и подчёркивание.</span>
        </label>
        <label>Часовой пояс
          <input class="field mt-1" autocapitalize="none" spellcheck="false" bind:value={zone} />
          <span class="text-xs text-neutral-400">По нему Secretary определяет дату ответа.</span>
        </label>
        <button class="btn min-h-11" disabled={busy}>Разрешить публикацию</button>
      </form>
    {:else if data}
      <p class="text-neutral-400">Выберите, чьи данные Secretary может использовать для быстрых ответов в чате и звонках. Сам режим включается отдельно в профиле.</p>
      {#if data.specialists.length}
        <button class="btn min-h-11" disabled={busy} onclick={start}>Выдать разрешение</button>
      {:else}
        <p>Нет доступных специалистов. Создайте локального специалиста или верните скрытого в список чатов.</p>
      {/if}
      {#each data.grants as item (item.id + '/' + item.key)}
        <section class="flex flex-col gap-3 rounded-xl border border-neutral-800 bg-neutral-900/50 p-4">
          <h2 class="font-medium text-neutral-50">{item.name} (№{item.id}) · {item.key}</h2>
          <div>
            <p class="mb-1 text-xs text-teal-300">{item.questions ? 'Только точные вопросы' : 'Разрешённые данные'}</p>
            {#each item.questions ?? item.labels as value}
              <p>{value}</p>
            {/each}
          </div>
          <p class="text-xs text-neutral-400">{item.zone} · {item.expires == null ? 'Нет публикации' :
            (item.expires > Date.now() ? 'Публикация до ' : 'Публикация истекла ') +
            expiry(item)}</p>
          <details>
            <summary class="cursor-pointer py-1 text-teal-300">Как поручить публикацию</summary>
            <p class="my-2 text-neutral-400">Пример сообщения для чата специалиста «{item.name}» (№{item.id})</p>
            <p class="select-all rounded-lg bg-neutral-800 p-3">Опубликуй через knowledge_publish полный ответ на завтра с указанием источника. {item.questions ? 'Точные вопросы' : 'Данные'} — «{(item.questions ?? item.labels).join('», «')}». Ключ {item.key}, текущая версия {item.revision}, часовой пояс {item.zone}. Сохрани остальные актуальные даты.</p>
          </details>
          {#if confirming === item}
            <p>Отозвать разрешение для «{item.name}» (№{item.id}) по ключу {item.key}? Secretary перестанет использовать эти данные.</p>
            <div class="flex gap-2">
              <button class="btn bg-red-200" onclick={() => run('knowledgeRevoke', {id:item.id,key:item.key,revision:item.revision})}>Да, отозвать</button>
              <button class="btn-ghost" onclick={() => confirming = null}>Отмена</button>
            </div>
          {:else}
            <button class="self-start py-2 text-red-300" disabled={busy} onclick={() => { status = error = ''; confirming = item; }}>Отозвать разрешение</button>
          {/if}
        </section>
      {:else}
        <p class="text-neutral-400">Разрешений пока нет.</p>
      {/each}
    {/if}
  </div>
</div>
