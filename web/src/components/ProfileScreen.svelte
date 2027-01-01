<script>
  import { getContext, tick, untrack } from 'svelte';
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
    initialScreen = 'main', scheduleChat = null, callActive = false,
    showProgress, onchangeprogress,
    videoInterval = '1',
    voiceStatus = '',
    assistantStatus = '',
    secretary = null, agent,
    sessions = [], nodes, desktopNode, desktops, nodesReady, revoked, initialMachines = false, initialAgent = null, onthread,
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

  const editors = {
    secretary: { title: 'Инструкции Secretary', hint: 'Как Secretary общается с тобой.' },
    specialist: { title: 'Инструкции специалистов', hint: 'Общие для всех специалистов. Их исполнители этих инструкций не получают.' },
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
  let phoneFromNodes = $state(false);
  let screen = $state(untrack(() => initialPhone ? 'phone' : initialMachines ? 'nodes' : initialScreen));
  $effect(() => {
    if (screen === 'knowledge' && connected && !knowledgeHost) screen = 'main';
  });
  const currentAgent = $derived(sessions.find(s => s.id === initialAgent));
  let detail, list = $state();
  let profileTop = 0;
  let proceduresButton;
  let editorDirty = $state(false);
  let specialistModel = $state(undefined);
  let editedOwner = $state(null);
  let ownerStatus = $state('');
  let ownerSaving = $state(false);
  let nameInput = $state(), nameButton = $state();
  const nameChanged = $derived(editedOwner !== null && editedOwner.trim() !== ownerName);
  $effect(() => { dirty = editorDirty || nameChanged; });

  async function open(next, button) {
    if (next === 'connect') return location.assign('/connect?login');
    if (list) profileTop = list.scrollTop;
    else proceduresButton = button;
    screen = next;
    await tick();
    detail?.querySelector('header button:not([hidden] *)')?.focus();
  }

  async function back() {
    if (screen === 'phone' && phoneFromNodes) {
      phoneFromNodes = false;
      screen = 'nodes';
      return;
    }
    if (initialAgent != null || initialMachines || screen === initialScreen) return onback();
    editorDirty = false;
    const previous = screen;
    screen = previous === 'procedures' ? 'skills' : 'main';
    await tick();
    if (list) {
      list.scrollTop = profileTop;
      list.querySelector(`[data-screen="${previous}"]`)?.focus({preventScroll:true});
    } else proceduresButton?.focus({preventScroll:true});
  }

  async function editName() {
    editedOwner = ownerName;
    ownerStatus = '';
    await tick();
    nameInput?.focus();
  }

  async function finishName(status = '') {
    editedOwner = null;
    ownerStatus = status;
    await tick();
    nameButton?.focus({preventScroll:true});
  }

  async function saveOwner(event) {
    event.preventDefault();
    const name = editedOwner.trim();
    if (!name || !nameChanged || ownerSaving) return;
    ownerSaving = true;
    ownerStatus = 'Сохраняю…';
    try {
      const response = await hostFetch('/settings/owner', {method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify({name})});
      if (!response.ok) throw new Error(await response.text());
      const saved = await response.json();
      onownerchange?.(saved.name);
      finishName('Сохранено');
    } catch (error) {
      ownerStatus = `Не удалось сохранить: ${error.message}`;
    } finally {
      ownerSaving = false;
      await tick();
      if (document.activeElement === document.body) nameInput?.focus();
    }
  }

  $effect(() => { if (screen === 'model' && !secretary) back(); });

  let modelError = $state(false);
  async function loadSpecialistModel() {
    modelError = false;
    try {
      const response = await hostFetch('/settings/specialist-model');
      if (!response.ok) throw new Error(await response.text());
      specialistModel = await response.json();
    } catch { modelError = true; }
  }
  async function saveSpecialistModel(value) {
    const response = await hostFetch('/settings/specialist-model', {method:'PUT', body:JSON.stringify(value)});
    if (!response.ok) throw new Error(await response.text());
    specialistModel = value;
  }
  loadSpecialistModel();
</script>

{#snippet row(target, label, hint = '', disabled = false)}
  <button type="button" class="row" data-screen={target} {disabled} onclick={() => open(target)}>
    <span class="min-w-0 flex-1">{label}{#if hint}<small>{hint}</small>{/if}</span>
    <Icon name="chevron" class="size-4 shrink-0 -rotate-90 text-neutral-400" />
  </button>
{/snippet}

{#snippet heading(title, close)}
  <header class="flex items-center gap-2 border-b border-neutral-800 p-2">
    <button class="icon-btn" aria-label="Назад" onclick={close}><Icon name="back" /></button>
    <h1 class="font-medium text-neutral-100">{title}</h1>
  </header>
{/snippet}

<div bind:this={detail} class:settings={screen !== 'mcp' && screen !== 'calls'}>
  {#if screen === 'switch' || initialAgent != null}
    {#key JSON.stringify([currentAgent?.harness, currentAgent?.model])}
      <SwitchSettings pair={currentAgent} {request} {connected} onback={back} />
    {/key}
  {:else if screen === 'knowledge' && (knowledgeHost || !connected)}
    {#key knowledgeHost}
      <KnowledgeAccess replyHost={knowledgeHost} {request} onback={back} />
    {/key}
  {:else if screen === 'phone'}
    <PhoneControl {phone} {connected} {onphone} onback={initialPhone ? () => onphone('chat') : back} />
  {:else if screen === 'apk'}
    <ApkUpdateScreen onback={back} />
  {:else if screen === 'nodes'}
    <Nodes {desktopNode} {desktops} {onthread} {nodes} {revoked} {phone} connected={connected && nodesReady}
      openPhone={() => { phoneFromNodes = true; screen = 'phone'; }} {request} onback={back} />
  {:else if screen === 'schedules'}
    <SchedulesScreen {request} {sessions} {scheduleChat} onback={back} />
  {:else if screen === 'agent-view'}
    <AgentView onback={back} />
  {:else if screen === 'mcp'}
    <McpServers {request} onback={back} />
  {:else if screen === 'secretary' || screen === 'specialist'}
    <InstructionsEditor role={screen} {...editors[screen]} bind:dirty={editorDirty} onback={back} />
  {:else if screen === 'hermes'}
    {#key JSON.stringify([routeHost, connected])}
      <HermesImport {request} {connected} onback={back} />
    {/key}
  {:else if screen === 'skills' || screen === 'procedures'}
    <div hidden={screen === 'procedures'}>
      <SkillsScreen {agent} {connected} {request} onprocedures={event => open('procedures', event.currentTarget)} onback={back} />
    </div>
    {#if screen === 'procedures'}
      <FactsScreen {connected} procedures {request} bind:dirty={editorDirty} onback={back} />
    {/if}
  {:else if screen === 'memory'}
    <FactsScreen {connected} {request} bind:dirty={editorDirty} onback={back} />
  {:else if screen === 'model' && secretary}
    <SpecialistModel value={specialistModel} {secretary} onsave={saveSpecialistModel} onback={back} />
  {:else if screen === 'calls'}
    <div class="page">
      {@render heading('Звонки', back)}
      <div class="overflow-y-auto p-4">
        <div class="mx-auto max-w-3xl">
          <CallSettings {routeHost} {connected} {realtime} {callActive} />
        </div>
      </div>
    </div>
  {/if}
</div>

{#if screen === 'main' && initialAgent == null}
  <div class="page">
    {@render heading('Профиль', () => {
      if (!ownerSaving && (!nameChanged || confirm('Выйти без сохранения имени?'))) onback();
    })}
    <div bind:this={list} class="min-h-0 flex-1 overflow-y-auto">
      <div class="mx-auto grid max-w-2xl gap-5 p-3 sm:p-5">
        <section>
          <h2>Личные данные</h2>
          <div class="group">
            {#if editedOwner === null}
              <button class="row" bind:this={nameButton} onclick={editName}>
                <span class="min-w-0 flex-1">{ownerName || 'Указать имя'}</span>
                <span class="text-sm text-teal-300">{ownerName ? 'Изменить имя' : 'Добавить'}</span>
              </button>
            {:else}
              <form class="grid gap-2 p-3" onsubmit={saveOwner}>
                <label for="owner-name">Имя</label>
                <input id="owner-name" class="field" bind:this={nameInput} bind:value={editedOwner} maxlength="80"
                  disabled={ownerSaving} autocomplete="name" placeholder="Как к тебе обращаться"
                  oninput={() => ownerStatus = ''}
                  onkeydown={event => { if (event.key === 'Escape' && !event.isComposing) finishName(); }} />
                <div class="flex flex-wrap justify-end gap-2">
                  <button type="button" class="btn-ghost" disabled={ownerSaving} onclick={() => finishName()}>Отмена</button>
                  <button class="btn" disabled={!editedOwner.trim() || !nameChanged || ownerSaving}>Сохранить</button>
                </div>
              </form>
            {/if}
            {#if ownerStatus}<p role="status" class="px-3 pb-3 text-sm text-neutral-300">{ownerStatus}</p>{/if}
          </div>
        </section>

        <section>
          <h2>Общение</h2>
          <div class="group">
            {@render row('calls', 'Звонки', 'Голос и модель на этом устройстве')}
            {@render row('schedules', 'Расписания')}
            <label class="row">
              <span>Кадры видеосообщений<small>На всех устройствах</small>
                {#if callActive}<small>Можно изменить после звонка</small>
                {:else if !videoInterval}<small>Настройка ещё не загружена</small>{/if}
              </span>
              <select class="max-w-full rounded-lg bg-neutral-800 px-2 text-sm" value={videoInterval}
                disabled={!videoInterval || callActive} onchange={onsaveVideoInterval}>
                <option value="1">1 в секунду</option>
                <option value="2">1 в 2 секунды</option>
              </select>
            </label>
            {#if voiceStatus}<p role="alert" class="p-3 text-sm">{voiceStatus}</p>{/if}
            <label class="row">
              <span>Промежуточные отчёты
                <small>Со следующего хода на всех устройствах. Итоги и вопросы приходят всегда.</small>
              </span>
              <input type="checkbox" role="switch" checked={intermediateReports} disabled={!connected} onclick={event => {
                event.preventDefault();
                onreportschange(!intermediateReports);
              }} />
            </label>
            <label class="row">
              <span><span id="fast-title">Быстрый режим</span>
                <small id="fast-description">В чате и звонках Secretary отвечает по данным специалистов и указывает источник. Личные ответы озвучивает только локально.</small>
              </span>
              <input type="checkbox" role="switch" aria-labelledby="fast-title" aria-describedby="fast-description" checked={fastMode} disabled={!connected} onclick={event => {
                event.preventDefault();
                onfastchange(!fastMode);
              }} />
            </label>
            {#if knowledgeHost}
              {@render row('knowledge', 'Разрешения специалистов', 'Данные для быстрых ответов в чате и звонках')}
            {/if}
            <label class="row">
              <span>Мессенджер
                <small>Скрывает рассуждения Secretary на всех устройствах. Со следующего хода меняет доставку ответов и уведомлений.</small>
              </span>
              <input type="checkbox" role="switch" checked={experimentalMode} disabled={!connected} onclick={event => {
                event.preventDefault();
                onexperimentalchange(!experimentalMode);
              }} />
            </label>
            {#if !connected}<p role="status" class="p-3 text-sm">Чтобы изменить отчёты и режим, подключись к серверу.</p>{/if}
          </div>
        </section>

        <section>
          <h2>Это устройство</h2>
          <div class="group">
            <label class="row">
              <span>Показывать ход работы</span>
              <input type="checkbox" role="switch" checked={showProgress} onchange={event => onchangeprogress(event.currentTarget.checked)} />
            </label>
            {#if Capacitor.isNativePlatform()}
              {#if Capacitor.isPluginAvailable('ApkUpdate')}
                {@render row('apk', 'Обновление приложения')}
              {/if}
              <button type="button" class="row" onclick={onrequestAssistant}>
                <span>Открывать Secretary кнопкой питания
                  {#if assistantStatus}<small role="status">{assistantStatus}</small>{/if}
                </span>
              </button>
              <button type="button" class="row text-red-400" onclick={onresetHost}>Сбросить адрес сервера и забыть вход</button>
            {:else}
              <label class="row">
                <span>Уведомления в браузере
                  {#if routeHost === null}<small>Дождись подключения к серверу</small>{/if}
                </span>
                <input type="checkbox" role="switch" disabled={routeHost === null} checked={browserNotifications} onchange={toggleNotifications} />
              </label>
            {/if}
          </div>
          {#if notificationStatus}<p role="alert" class="text-sm text-red-400">{notificationStatus}</p>{/if}
        </section>

        <section>
          <h2>Инструкции и память</h2>
          <div class="group">
            {@render row('secretary', editors.secretary.title)}
            {@render row('specialist', editors.specialist.title)}
            {@render row('memory', 'Память', 'Факты и договорённости')}
            {@render row('skills', 'Навыки', 'Навыки текущего агента и версии Secretary')}
          </div>
        </section>

        <section>
          <h2>Модели и агенты</h2>
          <div class="group">
            {@render row('switch', 'Смена модели при лимите')}
            {@render row('model', 'Модель новых специалистов', !secretary ? 'Нет данных о Secretary'
              : modelError ? 'Не удалось загрузить модель' : specialistModel === undefined ? 'Загрузка…'
              : specialistModel ? [harnessInfo(specialistModel.harness).title, modelLabel(specialistModel.model), specialistModel.reasoning].filter(Boolean).join(' · ')
              : 'Как у Secretary', !secretary || specialistModel === undefined)}
            {#if modelError}<button class="row" onclick={loadSpecialistModel}>Повторить загрузку</button>{/if}
            {@render row('agent-view', 'Что видят агенты', 'Инструкции, инструменты и параметры сессии')}
          </div>
        </section>

        <section>
          <h2>Подключения и импорт</h2>
          <div class="group">
            {#if Capacitor.isNativePlatform() && location.protocol === 'https:'}
              {@render row('connect', 'Secretary Connect', 'Подтверждение входа на другом устройстве')}
            {/if}
            {#if phone}
              {@render row('phone', 'Управление телефоном', phone.pending ? 'Ожидаем подтверждения' : phone.active ? 'Управление и отзыв доступа' : 'Выбор приложений и доступ')}
            {/if}
            {@render row('nodes', 'Устройства и подключения', 'Компьютеры, разрешения и отзыв доступа')}
            {@render row('mcp', 'MCP-серверы', 'Внешние инструменты агентов')}
            {@render row('hermes', 'Импорт Hermes', 'Отдельный архив на сервере')}
          </div>
        </section>
      </div>
    </div>
  </div>
{/if}

<style>
  .page { display:flex; flex-direction:column; height:100dvh; padding-bottom:var(--voice-preview-bottom, 0px); overflow-wrap:anywhere }
  .group { background:#111; border:1px solid #303030; border-radius:1rem; overflow:hidden }
  .group > :global(* + *) { border-top:1px solid #292929 }
  h2 { margin:0 .75rem .4rem; font-size:.875rem; font-weight:500; color:#b5b5b5 }
  .row { display:flex; width:100%; min-height:48px; align-items:center; justify-content:space-between;
    gap:.625rem; padding:.65rem .875rem; text-align:left; cursor:pointer }
  .row:has(select) { flex-wrap:wrap }
  .row:has(input) span { flex:1; min-width:0 }
  .row:hover { background:#1b1b1b }
  .row:disabled, .row:has(:disabled) { cursor:default; color:#aaa }
  small { display:block; font-size:.8125rem; color:#b5b5b5; margin-top:.125rem }
  .row input, .settings :global(.line input[type=checkbox]) {
    appearance:none; flex:none; width:44px; height:24px; padding:4px; background:#666;
    border-radius:99px; cursor:pointer;
  }
  .row input:checked, .settings :global(.line input[type=checkbox]:checked) { background:#0d9488 }
  .row input::before, .settings :global(.line input[type=checkbox]::before) {
    content:''; display:block; height:16px; width:16px; background:white; border-radius:50%;
  }
  .row input:checked::before, .settings :global(.line input[type=checkbox]:checked::before) { transform:translateX(20px) }
  .row input:disabled, .settings :global(.line input:disabled) { opacity:.5; cursor:default }
  .settings { overflow-wrap:anywhere }
  .settings :global(header) { border-color:#262626; padding:8px; gap:8px }
  .settings :global(header h1) { min-width:0; font-size:1rem; white-space:normal; line-height:1.35 }
  .settings :global(.text-neutral-500) { color:#aaa }
  .settings :global(:is(button,select,summary)), button, select, input.field { min-height:44px }
  .settings :global(header .icon-btn), header .icon-btn { min-width:44px }
  .settings :global(:focus-visible), .page :focus-visible { outline:2px solid #5eead4; outline-offset:-2px }
  input.field { font-size:1rem }
</style>
