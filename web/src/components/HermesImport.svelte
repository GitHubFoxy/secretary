<script>
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';

  let { connected, request, onback } = $props();
  let batches = $state(null);
  let preview = $state(null);
  let selected = $state([]);
  let reviewing = $state(false);
  let busy = $state(false);
  let error = $state('');
  let status = $state('');
  let filename = $state('');
  let scroller;
  let source = '';
  let disposed = false;

  // ProfileScreen remounts on disconnect and Host change.
  onMount(() => {
    if (connected) run('list');
    return () => { disposed = true; source = ''; };
  });

  function reset() {
    preview = null;
    selected = [];
    reviewing = false;
    source = filename = '';
  }

  async function run(action, fields = {}, file) {
    if (disposed || busy || !connected) return;
    busy = true;
    error = status = '';
    try {
      if (file) {
        reset();
        if (file.size > 512 * 1024) throw Error('Выберите JSON до 512 КиБ.');
        source = await file.text();
        if (disposed) return;
        try { JSON.parse(source); } catch { throw Error('Не удалось прочитать JSON. Проверьте формат файла.'); }
        filename = file.name;
      }
      const result = await request({type:'hermesImport', action, ...fields,
        ...(['preview','apply'].includes(action) ? {source, selected:[...selected]} : {})});
      if (disposed) return;
      batches = result.batches;
      if (action === 'preview') {
        const next = result.preview;
        if (!next?.digest || !Array.isArray(next.items)) throw Error('Не удалось проверить файл.');
        if (selected.some(i => !next.items[i] || next.items[i].duplicate ||
          next.items[i].role !== preview.items[i].role || next.items[i].key !== preview.items[i].key || next.items[i].text !== preview.items[i].text)) {
          selected = [];
          error = 'Записи изменились. Проверьте список и выберите их заново.';
        }
        preview = next;
        reviewing = selected.length > 0;
      } else {
        reset();
        if (action === 'apply') status = 'Импорт завершён. Проверьте записи в архиве.';
        if (action === 'rollback') status = 'Пакет удалён из архива.';
      }
    } catch (e) {
      if (disposed) return;
      reset();
      if (action !== 'preview') batches = null;
      error = e.message || 'Не удалось получить ответ от Host.';
    } finally {
      if (!disposed) {
        busy = false;
        scroller.scrollTop = 0;
      }
    }
  }

  function choose(event) {
    const file = event.target.files[0];
    event.target.value = '';
    if (file) run('preview', {}, file);
  }

  function rollback({id, digest, count}) {
    if (confirm(`Отозвать согласие и удалить пакет ${id} из архива? Записей: ${count}.`))
      run('rollback', {id, digest});
  }
</script>

{#snippet record(item)}
  <span class="block text-xs font-medium text-neutral-400"><bdi>{item.key}</bdi>
    {#if item.role} · {item.role === 'user' ? 'Пользователь' : 'Ассистент'}{/if}</span>
  <span class="mt-1 block whitespace-pre-wrap text-sm leading-5" dir="auto">{item.text}</span>
{/snippet}

<div class="flex h-dvh flex-col bg-neutral-950 text-sm text-neutral-200">
  <header class="flex items-center gap-2 border-b border-neutral-900 p-2">
    <button class="icon-btn" aria-label="Назад" onclick={onback}><Icon name="back" /></button>
    <h1 class="font-medium">Импорт Hermes</h1>
  </header>
  <div bind:this={scroller} class="flex-1 overflow-y-auto p-4">
    <div class="mx-auto max-w-2xl space-y-5 [overflow-wrap:anywhere]" aria-busy={busy}>
      <section class="space-y-2 rounded-xl border border-neutral-800 bg-neutral-900/50 p-3.5">
        <h2 class="font-medium">Изолированный архив</h2>
        <p class="text-neutral-400">Архив не участвует в поиске, памяти и выдаче через MCP. Навыки остаются текстом. Процессы с доступом к базе Host могут прочитать архив.</p>
        <p class="text-xs leading-5 text-amber-200">Для проверки весь JSON передаётся на локальный Host. В архив попадут только выбранные и подтверждённые записи. Уберите секреты до отправки.</p>
      </section>
      {#if !connected}
        <p role="status">Нет связи с Host. После подключения выберите файл заново.</p>
      {:else}
        {#if error}<p role="alert" class="text-red-300">{error}</p>{/if}
        {#if status || busy}<p role="status">{busy ? 'Ждём ответ Host…' : status}</p>{/if}
        {#if batches}
          {#if !preview}
            <div class="flex flex-wrap items-center gap-3">
              <label class="btn relative overflow-hidden focus-within:ring-2">
                Выбрать JSON
                <input type="file" accept=".json,application/json" class="absolute inset-0 w-full cursor-pointer opacity-0" disabled={busy} onchange={choose} />
              </label>
              <span class="text-xs text-neutral-400">До 512 КиБ</span>
            </div>
          {:else}
            <section class="space-y-3">
              <div>
                <h2 class="font-medium">{reviewing ? 'Согласование' : 'Выберите записи'} · {selected.length} из {preview.items.length}</h2>
                <p class="mt-1 text-xs text-neutral-400"><bdi>{filename}</bdi></p>
              </div>
              <div class="divide-y divide-neutral-800 overflow-hidden rounded-xl border border-neutral-800">
                {#each preview.items as item, i}
                  {#if reviewing}
                    {#if selected.includes(i)}<div class="p-3">{@render record(item)}</div>{/if}
                  {:else}
                    <label class="flex gap-3 p-3 has-checked:bg-neutral-900">
                      <input type="checkbox" class="size-4 shrink-0 accent-white" value={i} bind:group={selected} disabled={busy || item.duplicate} />
                      <span class="min-w-0">
                        {@render record(item)}
                        {#if item.duplicate}<span class="text-xs text-amber-200">Уже в архиве</span>{/if}
                      </span>
                    </label>
                  {/if}
                {/each}
              </div>
              <div class="flex flex-wrap gap-2">
                {#if reviewing}
                  <button class="btn" disabled={busy} onclick={() => run('apply', {digest:preview.digest})}>Подтвердить импорт · {selected.length}</button>
                  <button class="btn-ghost" disabled={busy} onclick={() => { reviewing = false; scroller.scrollTop = 0; }}>Изменить выбор</button>
                {:else}
                  <button class="btn" disabled={busy || !selected.length} onclick={() => run('preview')}>Проверить выбор</button>
                {/if}
                <button class="btn-ghost" disabled={busy} onclick={() => { reset(); scroller.scrollTop = 0; }}>Отмена</button>
              </div>
            </section>
          {/if}
        {/if}
        <section class="space-y-2">
          <div class="flex items-center justify-between">
            <h2 class="font-medium">Архив на Host{batches ? ' · ' + batches.length : ''}</h2>
            {#if !preview}
              <button class="icon-btn" aria-label="Обновить архив" disabled={busy} onclick={() => run('list')}><Icon name="refresh" class="size-4" /></button>
            {/if}
          </div>
          {#if batches}
            {#each batches as batch (batch.id)}
              <details class="rounded-xl border border-neutral-800 px-3">
                <summary class="cursor-pointer py-3">{new Date(batch.created).toLocaleString('ru-RU')} · Записей: {batch.count}</summary>
                <p class="pb-2 text-xs text-neutral-400">Пакет {batch.id}</p>
                {#each batch.items as item}
                  <div class="border-t border-neutral-800 py-3">{@render record(item)}</div>
                {/each}
                <button class="py-3 text-red-300 disabled:opacity-40" disabled={busy || !!preview} onclick={() => rollback(batch)}>Отозвать и удалить пакет</button>
                {#if preview}<p class="pb-2 text-xs text-neutral-400">Сначала завершите или отмените выбор.</p>{/if}
              </details>
            {:else}
              <p class="text-neutral-400">Архив пуст</p>
            {/each}
          {:else if !busy}
            <p class="text-neutral-400">Обновите архив, чтобы проверить состояние пакетов.</p>
          {/if}
        </section>
      {/if}
    </div>
  </div>
</div>
