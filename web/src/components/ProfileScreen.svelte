<script>
  import { getContext } from 'svelte';
  const hostFetch = getContext('hostFetch');
  import PhoneControl from './PhoneControl.svelte';
  import ApkUpdateScreen from './ApkUpdateScreen.svelte';
  import Nodes from './Nodes.svelte';
  import { notificationsEnabled, setNotificationsEnabled } from '../browser-notifications.js';
  import { Capacitor } from '@capacitor/core';
  import CallSettings from './CallSettings.svelte';
  import KnowledgeAccess from './KnowledgeAccess.svelte';
  import Icon from './Icon.svelte';
  import SchedulesScreen from './SchedulesScreen.svelte';
  import AgentView from './AgentView.svelte';
  import SkillsScreen from './SkillsScreen.svelte';
  import HermesImport from './HermesImport.svelte';
  import InstructionsEditor from './InstructionsEditor.svelte';
  import FactsScreen from './FactsScreen.svelte';
  import SwitchSettings from './SwitchSettings.svelte';
  import SpecialistModel from './SpecialistModel.svelte';
  import McpServers from './McpServers.svelte';
  import { harnessInfo, modelLabel } from '../agents.js';

  let {
    connected = false,
    initialPhone = false, phone, onphone,
    realtime,
    initialScreen = 'main', callActive = false,
    showProgress, onchangeprogress,
    videoInterval = '1',
    voiceStatus = '',
    assistantStatus = '',
    secretary = null, agent,
    sessions = [], nodes, initialMachines = false, initialAgent = null, onthread,
    ownerName = '', routeHost,
    dirty = $bindable(false),
    onback,
    onownerchange,
    intermediateReports,
    onreportschange,
    knowledgeHost,
    fastMode,
    onfastchange,
    experimentalMode,
    onexperimentalchange,
    request,
    onsaveVideoInterval,
    onrequestAssistant,
    onresetHost,
  } = $props();

  const switchClass = "h-6 w-11 shrink-0 cursor-pointer appearance-none rounded-full bg-neutral-600 p-1 checked:bg-teal-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-300 before:block before:size-4 before:rounded-full before:bg-white checked:before:translate-x-5";
  const editors = {
    secretary: { title: 'Secretary Agent', hint: 'Как Secretary Agent общается с тобой и что о тебе помнит.' },
    specialist: { title: 'Specialists', hint: 'Общие инструкции для всех Specialists. Workers их не получают.' },
  };
  let browserNotifications = $state(false);
  let notificationStatus = $state('');
  $effect(() => {
    browserNotifications = notificationsEnabled(routeHost);
    notificationStatus = '';
  });
  async function toggleNotifications(event) {
    const host = routeHost;
    const status = await setNotificationsEnabled(event.target.checked, host);
    if (host !== routeHost) return;
    notificationStatus = status;
    browserNotifications = notificationsEnabled(host);
    event.target.checked = browserNotifications;
  }
  let screen = $state('main');
  $effect(() => {
    if (screen === 'knowledge' && connected && !knowledgeHost) screen = 'main';
  });
  const currentAgent = $derived(sessions.find(s => s.id === initialAgent));
  screen = initialScreen;
  if (initialMachines) screen = 'nodes';
  let specialistModel = $state(undefined);
  let editedOwner = $state(ownerName);
  let ownerStatus = $state('');
  let ownerSaving = $state(false);
  $effect(() => { editedOwner = ownerName; });

  async function saveOwner(event) {
    event.preventDefault();
    const name = editedOwner.trim();
    if (!name || ownerSaving) return;
    ownerSaving = true;
    ownerStatus = 'Сохраняю…';
    try {
      const response = await hostFetch('/settings/owner', {method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify({name})});
      if (!response.ok) throw new Error(await response.text());
      const saved = await response.json();
      onownerchange?.(saved.name);
      ownerStatus = 'Сохранено';
    } catch (error) {
      ownerStatus = `Не удалось сохранить: ${error.message}`;
    } finally {
      ownerSaving = false;
    }
  }

  async function loadSpecialistModel() {
    try { const response = await hostFetch('/settings/specialist-model'); if (response.ok) specialistModel = await response.json(); } catch {}
  }
  async function saveSpecialistModel(value) {
    const response = await hostFetch('/settings/specialist-model', {method:'PUT', body:JSON.stringify(value)});
    if (!response.ok) throw new Error(await response.text());
    specialistModel = value;
  }
  loadSpecialistModel();
</script>

{#snippet row(label, hint, onclick)}
  <button type="button" class="flex w-full cursor-pointer items-center gap-3 px-3.5 py-3 text-left transition-colors hover:bg-neutral-800/60" {onclick}>
    <span class="min-w-0 flex-1"><span class="block text-sm text-neutral-100">{label}</span>{#if hint}<span class="block truncate text-xs text-neutral-500">{hint}</span>{/if}</span>
    <Icon name="chevron" class="size-3.5 shrink-0 -rotate-90 text-neutral-600" />
  </button>
{/snippet}


{#if screen === 'switch' || initialAgent != null}
  {#key JSON.stringify([currentAgent?.harness, currentAgent?.model])}
    <SwitchSettings pair={currentAgent} {request} {connected} onback={() => initialAgent != null ? onback() : (screen = 'main')} />
  {/key}
{:else if screen === 'knowledge' && (knowledgeHost || !connected)}
  {#key knowledgeHost}
    <KnowledgeAccess replyHost={knowledgeHost} {request} onback={() => (screen = 'main')} />
  {/key}
{:else if initialPhone || screen === 'phone'}
  <PhoneControl {phone} {connected} {onphone} onback={() => initialPhone ? onphone('chat') : (screen = 'main')} />
{:else if screen === 'apk'}
  <ApkUpdateScreen onback={() => (screen = 'main')} />
{:else if screen === 'nodes'}
  <Nodes {onthread} {nodes} {connected} {request} onback={() => initialMachines ? onback() : (screen = 'main')} />
{:else if screen === 'calls'}
  <div class="h-full overflow-y-auto p-4 text-neutral-100">
    <button class="mb-3 min-h-11" onclick={onback}>← Назад</button>
    <h1 class="mb-3 font-medium">Звонки</h1>
    <CallSettings {routeHost} {connected} {realtime} {callActive} />
  </div>
{:else if screen === 'schedules'}
  <SchedulesScreen {request} {sessions} onback={() => initialScreen === 'schedules' ? onback() : (screen = 'main')} />
{:else if screen === 'agent-view'}
  <AgentView onback={() => (screen = 'main')} />
{:else if screen === 'mcp'}
  <McpServers {request} onback={() => (screen = 'main')} />
{:else if screen === 'secretary' || screen === 'specialist'}
  <InstructionsEditor role={screen} {...editors[screen]} bind:dirty onback={() => (screen = 'main')} />
{:else if screen === 'hermes'}
  {#key JSON.stringify([routeHost, connected])}
    <HermesImport {request} {connected} onback={() => (screen = 'main')} />
  {/key}
{:else if screen === 'skills'}
  <SkillsScreen {agent} {connected} {request} onprocedures={() => (screen = 'procedures')} onback={() => (screen = 'main')} />
{:else if screen === 'procedures'}
  <FactsScreen procedures {request} bind:dirty onback={() => (screen = 'skills')} />
{:else if screen === 'memory'}
  <FactsScreen {request} bind:dirty onback={() => (screen = 'main')} />
{:else if screen === 'model' && secretary}
  <SpecialistModel value={specialistModel} {secretary} onsave={saveSpecialistModel} onback={() => (screen = 'main')} />
{:else}
  <div style:padding-bottom="var(--voice-preview-bottom, 0px)" class="flex h-dvh flex-col bg-neutral-950 text-neutral-200">
    <header class="flex items-center gap-2 border-b border-neutral-900 px-2 py-2">
      <button class="icon-btn" aria-label="Назад" onclick={onback}><Icon name="back" /></button>
      <h1 class="min-w-0 flex-1 truncate px-1 text-sm font-medium text-neutral-100">Профиль</h1>
    </header>

    <div class="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4">
      <section class="flex flex-col gap-2">
        <h2 class="text-[11px] uppercase tracking-wide text-neutral-500">Owner</h2>
        <form class="flex flex-col gap-2 rounded-xl border border-neutral-800 bg-neutral-900/50 p-3.5" onsubmit={saveOwner}>
          <label class="flex flex-col gap-1.5 text-sm text-neutral-100" for="owner-name">Имя
            <input id="owner-name" class="field" bind:value={editedOwner} maxlength="80" autocomplete="name" placeholder="Как к тебе обращаться" />
          </label>
          <div class="flex items-center justify-between gap-3">
            <span role="status" class="text-xs text-neutral-400">{ownerStatus}</span>
            <button class="btn shrink-0" disabled={!editedOwner.trim() || ownerSaving || editedOwner.trim() === ownerName}>Сохранить</button>
          </div>
        </form>
        <label class="flex items-center justify-between gap-3 rounded-xl border border-neutral-800 bg-neutral-900/50 px-3.5 py-3 text-sm text-neutral-100">
          <span><span id="fast-title">Быстрый режим</span>
            <span id="fast-description" class="mt-1 block text-xs text-neutral-400">В чате и звонках Secretary отвечает по данным специалистов и указывает источник. Личные ответы озвучивает только локально.</span>
          </span>
          <input type="checkbox" role="switch" class={switchClass} aria-labelledby="fast-title" aria-describedby="fast-description"
            checked={fastMode} disabled={!connected} onclick={event => {
              event.preventDefault();
              onfastchange(!fastMode);
            }} />
        </label>
        {#if knowledgeHost}
          <div class="rounded-xl border border-neutral-800 bg-neutral-900/50">
            {@render row('Разрешения специалистов', 'Данные для быстрых ответов в чате и звонках', () => (screen = 'knowledge'))}
          </div>
        {/if}
        <label class="flex items-center justify-between gap-3 rounded-xl border border-neutral-800 bg-neutral-900/50 px-3.5 py-3 text-sm text-neutral-100">
          <span>Промежуточные отчёты
            <span class="mt-1 block text-xs text-neutral-400">Со следующего хода Secretary кратко сообщает о важном прогрессе. Итог и вопросы, требующие вашего решения, приходят всегда.</span>
          </span>
          <input type="checkbox" checked={intermediateReports} disabled={!connected} onclick={event => {
            event.preventDefault();
            onreportschange(!intermediateReports);
          }} />
        </label>
        <label class="flex items-center justify-between gap-3 rounded-xl border border-neutral-800 bg-neutral-900/50 px-3.5 py-3 text-sm text-neutral-100">
          <span>Экспериментальный режим
            <span class="mt-1 block text-xs text-neutral-400">Скрывает Thinking в чате Secretary. Новый способ доставки ответов и уведомлений действует со следующего хода.</span>
          </span>
          <input type="checkbox" checked={experimentalMode} disabled={!connected} onclick={event => {
            event.preventDefault();
            onexperimentalchange(!experimentalMode);
          }} />
        </label>
      </section>

      <section class="flex flex-col gap-2">
        <h2 class="text-[11px] uppercase tracking-wide text-neutral-500">Агенты</h2>
        <div class="divide-y divide-neutral-800/80 overflow-hidden rounded-xl border border-neutral-800 bg-neutral-900/50">
          {@render row('Смена модели при лимите', 'Общие правила для всех чатов, Specialists и Workers', () => (screen = 'switch'))}
          {@render row('Расписания', 'Запланированные сообщения всех Session', () => (screen = 'schedules'))}
          {@render row('Что видят агенты', 'Промпты, инструменты и параметры Session', () => (screen = 'agent-view'))}
          {@render row('Secretary Agent', 'Инструкции: как общается и что помнит', () => (screen = 'secretary'))}
          {@render row('Skills', 'Навыки текущего агента и версии Secretary', () => (screen = 'skills'))}
          {@render row('Импорт Hermes', 'Изолированный архив на Host', () => (screen = 'hermes'))}
          {@render row('Машины', 'Подключение и отзыв доступа', () => (screen = 'nodes'))}
          {@render row('MCP-серверы', 'Внешние инструменты агентов', () => (screen = 'mcp'))}
          {@render row('Память', 'Факты и договорённости', () => (screen = 'memory'))}
          {@render row('Specialists', 'Инструкции для всех Specialists', () => (screen = 'specialist'))}
          <button type="button" class="flex w-full cursor-pointer items-center gap-3 px-3.5 py-3 text-left transition-colors hover:bg-neutral-800/60 disabled:cursor-default" disabled={!secretary} onclick={() => (screen = 'model')}>
            <span class="flex-1 text-sm text-neutral-100">Модель новых Specialists</span>
            {#if specialistModel !== undefined}
              <span class="flex min-w-0 items-center gap-1 truncate text-xs text-neutral-400">
                {#if specialistModel}<Icon name={specialistModel.harness} class="size-3.5 shrink-0 {harnessInfo(specialistModel.harness).accent}" />{modelLabel(specialistModel.model)}{#if specialistModel.reasoning} · {specialistModel.reasoning}{/if}{:else}Как у Secretary Agent{/if}
              </span>
            {/if}
            <Icon name="chevron" class="size-3.5 shrink-0 -rotate-90 text-neutral-600" />
          </button>
        </div>
      </section>

      <section class="flex flex-col gap-2">
        <h2 class="text-[11px] uppercase tracking-wide text-neutral-400">Звонки</h2>
        <CallSettings {routeHost} {connected} {realtime} {callActive} />
        <label class="flex items-center justify-between rounded-xl border border-neutral-800 bg-neutral-900/50 px-3.5 py-2.5 text-sm">
          Кадры видео
          <select class="bg-neutral-900 py-1 text-right text-neutral-200 disabled:text-neutral-400"
            value={videoInterval} disabled={!videoInterval || callActive} onchange={onsaveVideoInterval}>
            <option value="1">1 в секунду</option>
            <option value="2">1 в 2 секунды</option>
          </select>
        </label>
        {#if voiceStatus}<p role="alert" class="text-sm font-medium text-neutral-100">{voiceStatus}</p>{/if}
      </section>

        <section class="flex flex-col gap-2">
          <h2 class="text-[11px] uppercase tracking-wide text-neutral-500">Это устройство</h2>
          <div class="divide-y divide-neutral-800/80 overflow-hidden rounded-xl border border-neutral-800 bg-neutral-900/50 text-sm">
            <label class="flex min-h-12 cursor-pointer items-center justify-between gap-3 px-3.5 py-3 text-neutral-100">
              Показывать ход работы
              <input type="checkbox" role="switch" checked={showProgress} onchange={event => onchangeprogress(event.currentTarget.checked)}
                class={switchClass} />
            </label>
            {#if phone}
              {@render row('Управление телефоном', phone.pending ? 'Ожидаем подтверждения' : phone.active ? 'Управление и отзыв доступа' : 'Выбор приложений и доступ', () => (screen = 'phone'))}
            {/if}
            {#if Capacitor.isNativePlatform()}
            {#if Capacitor.isPluginAvailable('ApkUpdate')}
              {@render row('Обновление приложения', null, () => (screen = 'apk'))}
            {/if}
            <button type="button" class="flex w-full cursor-pointer items-center justify-between gap-3 px-3.5 py-3 text-left text-neutral-100 hover:bg-neutral-800/60" onclick={onrequestAssistant}>
              Открывать Secretary по Power
              {#if assistantStatus}<span role="status" class="text-xs text-neutral-400">{assistantStatus}</span>{/if}
            </button>
            <button type="button" class="w-full cursor-pointer px-3.5 py-3 text-left text-red-400 hover:bg-red-950/30" onclick={onresetHost}>Сбросить адрес Host</button>
            {:else}
            <label class="flex items-center justify-between gap-3 px-3.5 py-3 text-neutral-100">Уведомления в браузере <input type="checkbox" disabled={routeHost === null} checked={browserNotifications} onchange={toggleNotifications} /></label>
            {/if}
          </div>
          {#if notificationStatus}<p role="alert" class="text-sm text-red-400">{notificationStatus}</p>{/if}
        </section>
    </div>
  </div>
{/if}
