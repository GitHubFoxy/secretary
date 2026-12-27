<script>
  import { onMount } from 'svelte';
  import { skillDiff } from '../skill-diff.js';
  import Icon from './Icon.svelte';

  let { agent, request } = $props();
  let catalog = $state(null);
  let busy = $state(false);
  let error = $state('');
  let expanded = $state(null);
  let disposed = false;
  const contextNotice = 'У задач с навыком отдельный контекст модели. Одобрение и отзыв действуют во всех связанных чатах этой области.';

  // SkillsScreen destroys the section on disconnect or agent change.
  onMount(() => {
    load();
    return () => { disposed = true; };
  });

  async function load(command) {
    if (busy || disposed) return;
    busy = true;
    error = '';
    try {
      const result = await request(command ?? {type:'reviewSkills', id:agent.id});
      if (disposed) return;
      if (!Array.isArray(result.items) || typeof result.scope !== 'string' || !Number.isInteger(result.epoch))
        throw Error('Навыки недоступны.');
      if (catalog?.scope !== result.scope) expanded = null;
      catalog = result;
    } catch (e) {
      if (disposed) return;
      catalog = null;
      error = e.message || 'Не удалось обновить навыки.';
    } finally {
      if (!disposed) busy = false;
    }
  }

  function decide(item, decision, version) {
    if (busy || disposed) return;
    const {scope, epoch} = catalog;
    const {name, revision, draft} = item;
    const command = {type:'reviewSkillDecision', id:agent.id, scope, epoch, name, revision, decision};
    let question;
    if (decision === 'approve' || decision === 'reject') {
      command.digest = draft.digest;
      command.version = draft.version;
      question = decision === 'approve' ? `Одобрить и включить версию ${draft.version}?` : `Отклонить черновик версии ${draft.version}?`;
    } else if (decision === 'restore') {
      command.version = version;
      question = `Создать черновик из версии ${version}? Потребуется новое одобрение.`;
    } else {
      question = `Отключить навык${draft ? ' и удалить черновик' : ''}?`;
    }
    if (decision === 'approve' || decision === 'revoke') question += '\n\n' + contextNotice + '\n';
    if (confirm(`${question}\nНавык: ${name}\nОбласть: ${scope}`)) load(command);
  }
</script>

<section class="mb-5 rounded-xl border border-neutral-800 bg-neutral-900/50 px-3 py-2 text-sm [overflow-wrap:anywhere]" aria-busy={busy}>
  <div class="flex items-center justify-between gap-2">
    <h2 class="font-medium">Навыки на проверке</h2>
    <button class="icon-btn disabled:opacity-50" aria-label="Обновить навыки на проверке" disabled={busy} onclick={() => load()}>
      <Icon name="refresh" class="size-4" />
    </button>
  </div>
  <div class="mb-3 space-y-1.5 text-xs leading-5 text-neutral-400">
    <details>
      <summary class="cursor-pointer text-neutral-200">Как появляется черновик по проверенным ответам</summary>
      <p class="mt-2">Отправьте два разных примера с одной темой. На последней строке укажите точный ответ для проверки. Например</p>
      <p class="my-2 select-text text-neutral-100">Разбор ленты: убери повторы и серый цвет из ряда синий серый синий.<br />Контрольный ответ: синий</p>
      <p>Host сверяет итог сам. Если за 30 дней совпали шаги двух верных решений, появится черновик. До одобрения действующая версия сохраняется. Обновите список после проверки.</p>
      <p class="mt-2">Для новых примеров пишите ту же тему перед двоеточием. Для проверки используйте только обычные текстовые данные без личных сведений.</p>
    </details>
    <p>Новая задача в чате (текстом)<br /><span class="text-neutral-100">Для задачи «Сигналы»: …</span></p>
    <p>Для ручного подтверждения, если шаги в разделе «Способ:» верны, сразу отправьте отдельным сообщением <span class="text-neutral-100">«Способ верный»</span>. Затем обновите этот список в профиле.</p>
    <p>Изменение<br /><span class="text-neutral-100">Поправка для задачи «Сигналы»: …</span><br />Так же подтвердите способ и обновите список.</p>
    <p class="text-amber-200">{contextNotice}</p>
  </div>
  {#if error}
    <p role="alert" class="py-1 text-red-400">{error}</p>
  {:else if catalog}
    <p class="mb-2 text-xs leading-5 text-neutral-400">{agent.name || 'Агент'} · #{agent.id} · Область: {catalog.scope}</p>
    {#each catalog.items as item (item.name)}
      {@const draft = item.draft}
      <div class="border-t border-neutral-800">
        <button class="flex w-full flex-wrap items-center justify-between gap-2 py-3 text-left" aria-expanded={expanded === item.name}
          onclick={() => expanded = expanded === item.name ? null : item.name}>
          <span class="font-medium">{expanded === item.name ? '▾' : '▸'} {item.name}</span>
          {#if draft}
            <span class="rounded-md bg-amber-400/10 px-2 py-1 text-xs text-amber-200">Черновик · {draft.version}</span>
          {:else}
            <span class="text-xs text-neutral-400">{item.active == null ? 'Отключён' : 'Активна версия ' + item.active}</span>
          {/if}
        </button>
        {#if expanded === item.name}
          <div class="space-y-3 pb-3">
            {#if draft}
              <h3 class="text-xs text-neutral-400">SKILL.md · Черновик версии {draft.version}</h3>
              <pre class="whitespace-pre-wrap rounded-lg bg-neutral-950 p-3 font-sans">{draft.content}</pre>
              {#if item.content != null}
                <h3 class="text-xs text-neutral-400">Изменения относительно версии {item.active}</h3>
                <div class="overflow-hidden rounded-lg font-mono text-xs leading-5">
                  {#each skillDiff(item.content, draft.content) as change}
                    <div class="flex gap-2 px-2 py-1 {change.removed ? 'bg-red-400/10 text-red-200' : 'bg-emerald-400/10 text-emerald-200'}">
                      <span class="opacity-75">{change.line}</span><span>{change.removed ? '−' : '+'}</span>
                      <span class="min-w-0 whitespace-pre-wrap">{change.text}</span>
                    </div>
                  {:else}Текст совпадает{/each}
                </div>
              {:else}
                <p class="text-xs text-neutral-400">Активной версии нет</p>
              {/if}
            {/if}
            {#if item.content != null}
              <details open={!draft}>
                <summary class="cursor-pointer py-1 text-neutral-300">Активная версия {item.active} · SKILL.md</summary>
                <pre class="mt-1 whitespace-pre-wrap rounded-lg bg-neutral-950 p-3 font-sans">{item.content}</pre>
              </details>
            {/if}
            {#if draft}
              <div class="flex flex-wrap gap-1">
                <button class="btn" disabled={busy} onclick={() => decide(item, 'approve')}>Одобрить · {draft.version}</button>
                <button class="btn-ghost" disabled={busy} onclick={() => decide(item, 'reject')}>Отклонить</button>
              </div>
            {/if}
            <p class="text-xs leading-5 text-neutral-400">Вызов владельцем после одобрения<br /><span class="text-neutral-200">Для задачи «{item.name}»: ...</span></p>
            {#if item.versions.length}
              <details>
                <summary class="cursor-pointer py-2 text-neutral-300">Одобренные версии · {item.versions.length}</summary>
                {#each item.versions as version}
                  <div class="flex flex-wrap items-center justify-between gap-1 py-1">
                    Версия {version}
                    <button class="btn-ghost" disabled={busy || !!draft} onclick={() => decide(item, 'restore', version)}>В черновик</button>
                  </div>
                {/each}
              </details>
            {/if}
            {#if item.active != null}
              <button class="py-2 text-red-300" disabled={busy} onclick={() => decide(item, 'revoke')}>Отключить навык{draft ? ' и удалить черновик' : ''}</button>
            {/if}
          </div>
        {/if}
      </div>
    {:else}
      <p class="py-1 text-xs text-neutral-400">Нет навыков для проверки</p>
    {/each}
  {:else}
    <p role="status">Обновляю навыки…</p>
  {/if}
</section>
