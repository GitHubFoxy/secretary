<script>
  import { getContext, tick } from 'svelte';
  const hostFetch = getContext('hostFetch');
  import Icon from './Icon.svelte';
  import AgentSkills from './AgentSkills.svelte';
  import TextSkills from './TextSkills.svelte';
  import ReviewSkills from './ReviewSkills.svelte';
  let managed = $state(false);
  let { agent, connected, request, onback, onprocedures } = $props();
  let skills = $state([]), selected = $state(null), error = $state('');
  async function load() {
    try {
      const response = await hostFetch('/settings/skills');
      if (!response.ok) throw new Error(await response.text());
      skills = await response.json();
      if (selected) selected = skills.find(s => s.name === selected.name) || null;
      error = '';
    } catch (e) { error = String(e); }
  }
  function description(content) {
    const frontmatter = content.match(/^---\s*\n([\s\S]*?)\n---/);
    return frontmatter?.[1].match(/^description:\s*["']?(.+?)["']?\s*$/m)?.[1] || '';
  }
  async function action(method, version) {
    if (!confirm(method === 'DELETE' ? `Удалить ${selected.name}?` : 'Откатить навык к этой версии?')) return;
    try {
      const response = await hostFetch(`/settings/skills?name=${encodeURIComponent(selected.name)}`, { method, ...(version ? {body: JSON.stringify({version})} : {}) });
      if (!response.ok) throw new Error(await response.text());
      await load();
    } catch (e) { error = String(e); }
  }
  let scroller, backButton, managedButton = $state();
  let listTop = 0;
  function showSkill(skill) {
    listTop = scroller.scrollTop;
    selected = skill;
    scroller.scrollTop = 0;
    backButton.focus();
  }
  async function back() {
    if (selected) {
      const name = selected.name;
      selected = null;
      await tick();
      scroller.scrollTop = listTop;
      scroller.querySelector(`[data-skill="${CSS.escape(name)}"]`)?.focus({preventScroll:true});
    } else if (managed) {
      managed = false;
      error = '';
      await tick();
      managedButton.focus();
    } else onback();
  }
</script>
<div class="flex h-dvh flex-col bg-neutral-950 text-neutral-200">
  <header class="flex items-center gap-2 border-b border-neutral-900 px-2 py-2">
    <button bind:this={backButton} class="icon-btn" aria-label="Назад" onclick={back}><Icon name="back" /></button>
    <h1 class="px-1 text-sm font-medium text-neutral-100">{selected?.name || (managed ? 'Навыки Secretary' : 'Навыки')}</h1>
  </header>
  <div bind:this={scroller} class="mx-auto w-full max-w-2xl flex-1 overflow-y-auto p-4">
    {#if managed && error}<p role="alert" class="mb-3 text-red-400">{error}</p>{/if}
    {#if !managed}
      <div class="mx-auto max-w-2xl">
        <div class="mb-5 flex flex-wrap gap-2 border-b border-neutral-800 pb-3">
          <button bind:this={managedButton} class="btn-ghost" onclick={() => { managed = true; backButton.focus(); load(); }}>Навыки Secretary и версии</button>
          <button class="btn-ghost" onclick={onprocedures}>Процедурные навыки и предложения</button>
        </div>
        {#key JSON.stringify([agent?.id, agent?.folder, agent?.harness, agent?.model, agent?.hidden, agent?.orphaned_worker])}
          {#if connected && agent?.id && agent.node_id == null}
            <TextSkills {agent} {request} />
            <ReviewSkills {agent} {request} />
          {/if}
          <AgentSkills {agent} {connected} {request} />
        {/key}
      </div>
    {:else if selected}
      <p class="mb-3 text-xs text-neutral-400">Текущая версия: {new Date(selected.date).toLocaleString('ru-RU')}</p>
      <pre class="whitespace-pre-wrap break-words rounded-xl bg-neutral-900 p-3 text-sm">{selected.content}</pre>
      <h2 class="mt-5 mb-2 text-sm">Версии</h2>
      {#each selected.versions as version}
        <div class="flex items-center justify-between gap-2 border-b border-neutral-800 py-2 text-sm">
          <span>{new Date(Number(version.split('-')[0])).toLocaleString('ru-RU')}</span>
          <button class="text-blue-400" onclick={() => action('POST', version)}>Откатить к этой версии</button>
        </div>
      {:else}<p class="text-sm text-neutral-500">Предыдущих версий нет</p>{/each}
      {#if !selected.builtin}<button class="mt-5 text-sm text-red-400" onclick={() => action('DELETE')}>Удалить навык</button>{/if}
    {:else}
      <p class="mb-3 text-xs text-neutral-400">Здесь хранятся файлы и версии Secretary. Доступность для текущего агента проверяется отдельно.</p>
      {#each skills as skill}
        <button class="block w-full border-b border-neutral-800 py-3 text-left" data-skill={skill.name} onclick={() => showSkill(skill)}>
          <span class="block text-sm">{skill.name}</span><span class="block text-xs text-neutral-400">{description(skill.content)}</span><span class="text-xs text-neutral-500">{new Date(skill.date).toLocaleString('ru-RU')}</span>
        </button>
      {:else}<p class="text-sm text-neutral-500">Навыков пока нет</p>{/each}
    {/if}
  </div>
</div>
