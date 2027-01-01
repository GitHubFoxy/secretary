<script>
  import Icon from './Icon.svelte';
  let { request, onback } = $props();
  let servers = $state(null), error = $state(''), busy = $state(false), adding = $state(false);
  let name = $state(''), type = $state('stdio'), command = $state(''), args = $state(''), url = $state(''), values = $state(''), roles = $state([]), confirmed = $state(false);

  async function load() {
    busy = true;
    error = '';
    try { servers = (await request({type:'mcpList'}, 15000)).servers; }
    catch (e) { error = e.message; }
    finally { busy = false; }
  }
  load();
  async function save(next) {
    busy = true; error = '';
    try { await request({type:'mcpSave', servers:next}); servers = next; return true; }
    catch (e) { error = e.message; return false; }
    finally { busy = false; }
  }
  const access = {secretary: 'Secretary Agent', specialist: 'Specialists', worker: 'Workers'};

  async function update(server, patch, input) {
    const next = servers.map(s => s.name === server.name ? {...s, ...patch} : s);
    if (!await save(next)) input.checked = !input.checked;
  }

  function toggleRole(selected, role, input, server) {
    const next = input.checked ? [...selected, role] : selected.filter(r => r !== role);
    if (server) update(server, {roles: next}, input);
    else roles = next;
  }

  async function add() {
    error = '';
    try {
      const entries = values.split('\n').filter(line => line.trim()).map(line => {
        const split = line.indexOf('=');
        if (split < 1) throw new Error('Каждая строка env или headers должна иметь вид ИМЯ=значение');
        return [line.slice(0, split).trim(), line.slice(split + 1)];
      });
      if (new Set(entries.map(([key]) => key)).size !== entries.length) throw new Error('Имена env или headers повторяются');
      const base = {name: name.trim(), enabled: true, roles};
      const server = type === 'stdio' ? {...base, type, command:command.trim(), args:args.split('\n').filter(Boolean), env:Object.fromEntries(entries)} : {...base, type, url:url.trim(), headers:Object.fromEntries(entries)};
      if (type === 'stdio' && !confirmed) throw new Error('Подтвердите запуск сервера с вашими правами');
      if (await save([...servers, server])) { adding = false; name = ''; command = ''; args = ''; url = ''; values = ''; roles = []; confirmed = false; }
    } catch (e) { error = e.message; }
  }
</script>

{#snippet permissions(selected, server)}
  <fieldset class="min-w-0">
    <legend class="text-xs text-neutral-400">Доступ по ролям</legend>
    {#each Object.entries(access) as [role, title]}
      <label class="flex min-h-11 cursor-pointer items-center justify-between gap-2">
        {title}
        <input type="checkbox" class="size-5 accent-teal-500" checked={selected.includes(role)}
          disabled={busy} onchange={e => toggleRole(selected, role, e.currentTarget, server)} />
      </label>
    {/each}
  </fieldset>
{/snippet}

<div class="flex h-dvh flex-col bg-neutral-950 text-neutral-200">
  <header class="flex items-center gap-2 border-b border-neutral-900 px-2 py-2">
    <button class="icon-btn size-11" aria-label="Назад" onclick={onback}><Icon name="back" /></button>
    <h1 class="min-w-0 flex-1 truncate px-1 text-sm font-medium text-neutral-100">MCP-серверы</h1>
  </header>
  <div class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 text-sm [&>*]:shrink-0">
    <p class="text-neutral-400">Изменения действуют со следующего хода. Настройки самих harness могут подключать другие серверы.</p>
    {#if servers === null}
      {#if busy}<p role="status">Загрузка…</p>
      {:else}<button class="btn-ghost" onclick={load}>Повторить</button>{/if}
    {:else}
      {#each servers as server (server.name)}
        <section aria-label={server.name} class="rounded-xl border border-neutral-800 bg-neutral-900/50 px-3.5">
          <label class="flex min-h-12 cursor-pointer items-center justify-between gap-3 font-medium text-neutral-100">
            <span class="break-all">{server.name}</span>
            <input type="checkbox" role="switch" checked={server.enabled} disabled={busy}
              onchange={e => update(server, {enabled: e.currentTarget.checked}, e.currentTarget)}
              class="h-6 w-11 shrink-0 cursor-pointer appearance-none rounded-full bg-neutral-600 p-1 checked:bg-teal-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-300 before:block before:size-4 before:rounded-full before:bg-white checked:before:translate-x-5" />
          </label>
          <details class="group mb-3 border-y border-neutral-800 text-neutral-400">
            <summary class="flex min-h-11 cursor-pointer items-center gap-2 py-2">
              <span class="min-w-0 flex-1 truncate group-open:whitespace-normal group-open:wrap-anywhere">{server.type === 'stdio' ? server.command : server.url}</span>
              <Icon name="chevron" class="size-4 shrink-0 group-open:rotate-180" />
            </summary>
          </details>
          {@render permissions(server.roles, server)}
          <div class="mt-1 flex justify-end border-t border-neutral-800">
            <button class="flex min-h-11 items-center gap-2 text-sm text-neutral-400 hover:text-red-400" disabled={busy}
              onclick={() => {
                if (confirm(`Удалить сервер «${server.name}»?`)) save(servers.filter(s => s.name !== server.name));
              }}>
              <Icon name="trash" class="size-4" /> Удалить
            </button>
          </div>
        </section>
      {/each}
      {#if !adding}<button class="min-h-11 rounded-xl bg-neutral-800 px-3 py-2" onclick={() => adding = true}>Добавить сервер</button>
      {:else}
        <form class="flex flex-col [&_input:not([type=checkbox])]:min-h-11 [&_select]:min-h-11 [&_button]:min-h-11 gap-3 rounded-xl border border-neutral-800 bg-neutral-900 p-3" onsubmit={e => { e.preventDefault(); add(); }}>
          <label>Имя <input class="mt-1 block w-full rounded bg-neutral-800 p-2" bind:value={name} required /></label>
          <label>Тип <select class="mt-1 block w-full rounded bg-neutral-800 p-2" bind:value={type}><option value="stdio">stdio</option><option value="http">HTTP</option></select></label>
          {#if type === 'stdio'}
            <label>Команда <input class="mt-1 block w-full rounded bg-neutral-800 p-2" bind:value={command} required /></label>
            <label>Аргументы, по одному на строку <textarea class="mt-1 block w-full rounded bg-neutral-800 p-2" bind:value={args}></textarea></label>
          {:else}
            <label>URL <input class="mt-1 block w-full rounded bg-neutral-800 p-2" type="url" bind:value={url} required /></label>
          {/if}
          <label>{type === 'stdio' ? 'Переменные окружения' : 'Заголовки'}, по одной строке ИМЯ=значение <textarea class="mt-1 block w-full rounded bg-neutral-800 p-2" bind:value={values} placeholder={'TOKEN=${secret:NAME}'}></textarea></label>
          <p class="text-neutral-400">Для секретов используйте ссылку ${'{secret:NAME}'} и запросите значение у агента.</p>
          {@render permissions(roles, null)}
          {#if type === 'stdio'}<label class="flex min-h-11 items-center gap-2 text-amber-300"><input type="checkbox" bind:checked={confirmed} /> Подтверждаю: сервер запускается с вашими правами на Host</label>{/if}
          <div class="flex gap-3"><button class="rounded bg-amber-700 px-3 py-2" disabled={busy}>Добавить</button><button type="button" class="rounded bg-neutral-800 px-3 py-2" onclick={() => adding = false}>Отмена</button></div>
        </form>
      {/if}
    {/if}
    {#if error}<p role="alert" class="wrap-anywhere text-red-400">{error}</p>{/if}
  </div>
</div>
