<script>
  import Procedures from "./Procedures.svelte";
  import Icon from './Icon.svelte';
  import MemoryEditor from './MemoryEditor.svelte';

  let { request, connected = true, onback, procedures = false, dirty = $bindable(false) } = $props();
  let id = $state(1), data = $state(null), busy = $state(false), error = $state('');
  let markdown = $state(false), fileDirty = $state(false), draft = $state(null);
  let project = $derived(data?.projects.find(p => p.id === id));
  const label = p => `#${p.id} · ${p.name}`;
  const destinationGeneral = '#1 · Общая (только Secretary)';
  let destination = $derived(id === 1 ? destinationGeneral : project && label(project));
  let sources = $derived(project && data.canJoin && !data.facts.length
    ? data.projects.filter(p => p.id !== id && p.id !== 1 && p.folder === project.folder && p.scope !== data.scope)
    : []);

  $effect(() => { dirty = fileDirty || !!draft; });

  let recover = $state(null);
  let generation = 0;
  $effect(() => {
    if (connected && recover !== null && !busy && !draft && !markdown) load(recover);
  });

  async function load(nextId, retry = true) {
    const current = ++generation;
    recover = null;
    busy = true;
    error = '';
    try {
      const result = await request({ type: 'facts', id: nextId }, 15000);
      if (current !== generation) return;
      data = result;
      id = nextId;
    } catch (e) {
      if (current !== generation) return;
      data = null;
      id = nextId;
      if (e.disconnected && !connected) {
        recover = nextId;
        error = 'Нет связи. Память загрузится после подключения.';
      } else if (retry && (e.uncertain || e.disconnected)) {
        return load(nextId, false);
      } else {
        error = e.uncertain ? 'Память не ответила вовремя. Попробуйте обновить.' : e.message;
      }
    } finally { if (current === generation) busy = false; }
  }

  async function mutate(command) {
    busy = true;
    error = '';
    try {
      await request({ ...command, id, scope: data.scope });
    } catch (e) {
      error = e.message;
      busy = false;
      return;
    }
    draft = null;
    await load(id);
  }

  function edit({ key = '', value = '', version = 0, file, fileVersion } = {}) {
    markdown = false;
    error = '';
    draft = { key, value, version, file, fileVersion, epoch: data.epoch };
  }

  function back() {
    if (!draft) return onback();
    draft = null;
    if (error) load(id);
  }

  function forget({ key, version }) {
    if (confirm(`Забыть «${key}»? Чат и файлы Markdown сохранятся. Следующий ход начнётся без прежнего контекста модели. Все обученные текстовые процедуры этой области станут недоступны, включая их версии.`))
      mutate({ type: 'factForget', key, version });
  }

  function join(source) {
    if (confirm(`Привязать ${destination} к ${label(source)}? Оба проекта будут читать и менять одни и те же факты.`))
      mutate({ type: 'factJoin', from: source.id, fromScope: source.scope });
  }

  function decide(action, version = 0) {
    mutate({ type: 'autoSkillDecision', action, version, revision: data.auto.revision });
  }

  load(1);
</script>

{#if markdown}
  <MemoryEditor {connected} bind:dirty={fileDirty} onback={() => markdown = false} oncopy={edit} destination={data && destination} />
{:else}
  <div class="flex h-dvh flex-col bg-neutral-950 text-sm text-neutral-200">
    <header class="flex items-center gap-2 border-b border-neutral-900 px-2 py-2">
      <button class="icon-btn" aria-label="Назад" disabled={busy && !!data} onclick={back}><Icon name="back" /></button>
      <h1 class="flex-1 font-medium">Память</h1>
      {#if !draft}
        <button class="btn-ghost" disabled={busy && !!data} onclick={() => markdown = true}>Файлы Markdown</button>
      {/if}
    </header>
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="mx-auto grid max-w-xl grid-cols-1 gap-3 p-4 [overflow-wrap:anywhere]">
        {#if error}
          <p role="alert" class="text-red-400">{error}</p>
          {#if !draft}<button class="btn-ghost" onclick={() => load(id)}>Обновить</button>{/if}
        {/if}
        {#if busy}<p role="status" class="text-neutral-400">Подожди…</p>{/if}
        {#if draft}
          <h2 class="font-medium">{draft.version ? 'Исправить факт' : 'Новый факт'} · {destination}</h2>
          {#if draft.file}
            <p class="text-neutral-400">Проверь фрагмент из «{draft.file}». Файл останется без изменений. Исправить факт можно после сохранения.</p>
          {/if}
          <form class="grid grid-cols-1 gap-3" onsubmit={event => {
            event.preventDefault();
            mutate({ type: 'factSave', ...draft, key: draft.version ? draft.key : draft.key.trim(), value: draft.value.trim() });
          }}>
            <label>Ключ · {draft.key.length}/60
              <input class="field mt-1" readonly={!!draft.version} maxlength="60" bind:value={draft.key} />
            </label>
            <label>Значение · {draft.value.length}/300
              {#if draft.file}
                <textarea class="field mt-1" rows="5" readonly value={draft.value}></textarea>
              {:else}
                <textarea class="field mt-1" rows="5" bind:value={draft.value}></textarea>
              {/if}
            </label>
            {#if draft.value.length > 300}<p class="text-red-400">Сократи текст до 300 символов.</p>{/if}
            <div class="flex gap-2">
              <button class="btn" disabled={busy || !draft.key.trim() || !draft.value.trim() || draft.value.length > 300}>Сохранить факт</button>
              <button class="btn-ghost" type="button" disabled={busy} onclick={back}>Отмена</button>
            </div>
          </form>
        {:else if data}
          <select class="field" aria-label="Чья память" disabled={busy} value={id} onchange={event => load(Number(event.currentTarget.value))}>
            <option value={1}>{destinationGeneral}</option>
            {#each data.projects as p}<option value={p.id}>{label(p)}</option>{/each}
          </select>
          {#if data.evolution}<Procedures expanded={procedures} data={data.evolution} {busy} {mutate} />{/if}
          {#if data.auto}
            {@const auto = data.auto}
            {@const pending = auto.versions.some(v => v.state === 'pending')}
            <details class="rounded-xl border border-neutral-800 p-3">
              <summary>Пилот с ручным одобрением «Сводка работ» · {auto.enabled ? auto.active ? 'версия ' + auto.active : 'обучение' : 'выключен'}</summary>
              <p class="my-2 text-neutral-400">После двух разных сводок с одинаковой поправкой появится предложение. Начните со строки «Сводка выполненных за вчера». Ниже укажите работы по одной на строку, например «A | готово | 2026-05-10T09:00Z | –». После ответа напишите «Считай только готовые по дате завершения, без даты отдельно, по номеру, сверь номера и количество». Можно заменить «отдельно» на «уточняй», «по номеру» на «по времени завершения», «номера и количество» на «количество». При смене активной версии контекст основного чата сбросится.</p>
              <button class="btn-ghost" disabled={busy} onclick={() => decide(auto.enabled ? 'disable' : 'enable')}>{auto.enabled ? 'Выключить' : 'Включить обучение'}</button>
              {#if auto.enabled}
                {#each auto.versions as v (v.id)}
                  <section class="mt-3 border-t border-neutral-800 pt-3">
                    <strong>№{v.id} · {v.state === 'pending' ? 'предложение' : v.id === auto.active ? 'применяется' : 'архив'}</strong>
                    <p class="my-2">{v.instruction}</p>
                    <p class="text-xs text-neutral-400">Возможности — {v.capabilities.join(', ')}. Разрешения — {v.permissions.join(', ') || 'не нужны'}.</p>
                    {#if v.state === 'pending'}
                      <button class="btn" disabled={busy} onclick={() => decide('approve', v.id)}>Одобрить</button>
                      <button class="btn-ghost" disabled={busy} onclick={() => decide('reject', v.id)}>Отклонить</button>
                    {:else if v.id !== auto.active && !pending}
                      <button class="btn-ghost" disabled={busy} onclick={() => decide('restore', v.id)}>Восстановить №{v.id}</button>
                    {/if}
                  </section>
                {/each}
              {/if}
            </details>
          {/if}
          {#if id===1}<p class="text-sm text-neutral-300">В основном чате и звонке можно сказать «Запомни цвет: синий» или «Покажи память». Изменения подтверждаете вы.</p>{/if}
          {#if project}<p class="text-xs text-neutral-400">{project.folder}</p>{/if}
          <p class="text-xs leading-relaxed text-neutral-400">Чтобы старые ответы не влияли на новые, после исправления или забывания факта все связанные сессии начинают с чистого контекста. Прежняя история видна в чате, но исключена из поиска по памяти (recall) и продолжения сессии (resume). Старые файлы Markdown сохраняются. Все обученные текстовые процедуры этой области и их версии станут недоступны.</p>
          <div class="flex items-center justify-between">
            <h2 class="font-medium">Факты · {data.facts.length}</h2>
            <button class="btn" disabled={busy} onclick={() => edit()}>Добавить факт</button>
          </div>
          {#each data.suggestions ?? [] as suggestion (suggestion.value)}
            <button class="btn" disabled={busy} onclick={() => edit(suggestion)}>
              Повторяющееся предпочтение. Проверить и добавить — {suggestion.value}
            </button>
          {/each}
          {#each data.facts as fact (fact.key)}
            <article class="rounded-xl border border-neutral-800 bg-neutral-900/50 px-3 pt-3">
              <h3 class="font-medium text-white">{fact.key}</h3>
              <p class="my-1 whitespace-pre-wrap">{fact.value}</p>
              <p class="text-xs text-neutral-400">{fact.source} · {new Date(fact.updatedAt).toLocaleString('ru-RU')}</p>
              <div class="flex gap-5">
                <button class="py-2.5" disabled={busy} onclick={() => edit(fact)}>Исправить</button>
                <button class="py-2.5 text-red-400" disabled={busy} onclick={() => forget(fact)}>Забыть</button>
              </div>
            </article>
          {:else}
            <p class="text-neutral-400">Фактов пока нет.</p>
          {/each}
          {#if sources.length}
            <p class="text-neutral-400">Папка совпадает, но память раздельная. Чтобы пользоваться общими фактами, выбери проект для привязки.</p>
            {#each sources as source}
              <button class="field text-left" disabled={busy} onclick={() => join(source)}>Привязать к {label(source)}</button>
            {/each}
          {/if}
        {/if}
      </div>
    </div>
  </div>
{/if}
