<script>
  import { getContext } from 'svelte';
  const hostFetch = getContext('hostFetch');
  import Icon from './Icon.svelte';
  let { connected, onback, oncopy, destination, dirty = $bindable(false) } = $props();
  let editor = $state();
  // В textarea перенос CRLF занимает одну позицию, в исходном файле — две.
  function fileOffset(offset) {
    for (const match of saved.matchAll(/\r\n/g)) {
      if (match.index >= offset) break;
      offset++;
    }
    return offset;
  }
  function copySelection() {
    const value = saved.slice(fileOffset(editor.selectionStart), fileOffset(editor.selectionEnd)).trim();
    if (!value) {
      status = 'Выдели текст в файле.';
      return;
    }
    if (value.length > 300) {
      status = 'Выдели фрагмент до 300 символов.';
      return;
    }
    oncopy({ value, file: name, fileVersion: version });
  }
  let files = $state([]), name = $state(''), text = $state(''), saved = $state(''), version = $state('');
  let status = $state(''), busy = $state(false);
  $effect(() => { dirty = !!name && text !== saved; });
  const url = (file) => `/settings/memory?name=${encodeURIComponent(file)}`;
  // null — чтение завершено, пустая строка — нужен список файлов.
  let pending = $state(''), failed = $state(null);
  $effect(() => {
    const file = pending;
    if (file === null) return;
    if (!connected) {
      status = 'Нет связи. Загрузка продолжится после подключения.';
      return;
    }
    const controller = new AbortController();
    read(file, controller.signal);
    return () => controller.abort();
  });

  async function read(file, cancelled) {
    status = 'Загрузка…';
    failed = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const signal = AbortSignal.any([cancelled, AbortSignal.timeout(15000)]);
      try {
        const response = await hostFetch(file ? url(file) : '/settings/memory', { signal });
        if (!response.ok) throw new Error(await response.text());
        const data = await response.json();
        if (cancelled.aborted) return;
        if (file) {
          name = file;
          text = saved = data.text;
          version = data.version;
        } else files = data;
        status = '';
        break;
      } catch (err) {
        if (cancelled.aborted || !connected) return;
        const network = signal.aborted || err instanceof TypeError;
        if (network && !attempt) continue;
        failed = file;
        status = network ? 'Не удалось загрузить файлы памяти. Проверьте соединение.' : err.message;
      }
    }
    pending = null;
  }

  async function save() {
    busy = true;
    try {
      const value = text;
      const response = await hostFetch(url(name), { method: 'PUT', body: JSON.stringify({ text: value, version }) });
      if (!response.ok) throw new Error(await response.text());
      const data = await response.json(); saved = value; version = data.version; status = 'Сохранено';
    } catch (err) { status = `Не удалось сохранить: ${err.message || err}`; }
    finally { busy = false; }
  }
  async function remove() {
    if (!confirm(`Удалить ${name}?`)) return;
    busy = true;
    try {
      const response = await hostFetch(url(name), { method: 'DELETE', body: JSON.stringify({ version }) });
      if (!response.ok) throw new Error(await response.text());
      name = ''; dirty = false; pending = '';
    } catch (err) { status = `Не удалось удалить: ${err.message || err}`; }
    finally { busy = false; }
  }
  function back() {
    if (dirty && !confirm('Выйти без сохранения?')) return;
    if (name) { name = ''; dirty = false; pending = ''; } else onback();
  }
</script>

<div class="flex h-dvh flex-col bg-neutral-950 text-neutral-200">
  <header class="flex items-center gap-2 border-b border-neutral-900 px-2 py-2">
    <button class="icon-btn" aria-label="Назад" onclick={back}><Icon name="back" /></button>
    <h1 class="min-w-0 flex-1 truncate px-1 text-sm font-medium text-neutral-100">{name || 'Файлы Markdown'}</h1>
    {#if name}<button class="btn px-3 py-1.5 text-xs" disabled={!dirty || busy} onclick={save}>Сохранить</button>{/if}
  </header>
  <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
    {#if name}
      <textarea bind:this={editor} class="field min-h-0 flex-1 resize-none font-mono text-xs leading-relaxed" aria-label={`Память: ${name}`} spellcheck="false" bind:value={text}></textarea>
      {#if destination}
        <p class="text-xs text-neutral-400 [overflow-wrap:anywhere]">
          {dirty ? 'Сначала сохрани файл.' : 'Выдели текст и проверь его перед сохранением.'}
          Куда копируем — {destination}. Оригинал останется в файле.
        </p>
        <button class="btn" disabled={busy || dirty} onclick={copySelection}>Выделенное в факт</button>
      {/if}
      <button class="self-start text-sm text-red-400" disabled={busy} onclick={remove}>Удалить файл</button>
    {:else}
      <p class="text-xs text-neutral-500">Файлы памяти агентов на Host.</p>
      {#if pending === null && failed !== ''}
        {#each files as file}
          <button class="rounded-xl border border-neutral-800 px-3 py-3 text-left text-sm hover:bg-neutral-800/60" onclick={() => pending = file}>{file}</button>
        {:else}
          <p class="text-sm text-neutral-500">Пока нет файлов памяти.</p>
        {/each}
      {/if}
    {/if}
    {#if failed !== null && pending === null}<button class="btn-ghost" onclick={() => pending = failed}>Обновить</button>{/if}
    {#if status}<p role="status" class="text-xs text-neutral-500">{status}</p>{/if}
  </div>
</div>
