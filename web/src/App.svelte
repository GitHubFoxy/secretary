<script>
  import { onMount, tick } from 'svelte';
  import { createReplyNotifications } from './browser-notifications.js';
  import { createConnection } from './connection.js';
  import { createDelivery, deliveryError } from './delivery.js';
  import { createDrafts } from './drafts.js';
  import { createCamera } from './camera.js';
  import { mergeHistory, insertVoices, mergeApprovals, isNewLiveMessage } from './history.js';
  import { HISTORY_INITIAL_LIMIT, retryDelay, mergeOlder, needsInitialTopup } from './history-prefetch.js';
  import { shouldReloadNotes } from './notes.js';
  import { createInterruptFeedback } from './interrupt-feedback.js';
  import { createUpdateChecker, prepareUpdate, takeUpdate, switchDocument } from './updates.js';
  import QueuePanel from './components/QueuePanel.svelte';
  import { splitQueue, shouldShowActivity } from './pending-message.js';
  import { keyboardInset } from './viewport.js';
  import { machineLabel } from './nodes.js';
  import WorkingSheet from './components/WorkingSheet.svelte';
  import TopBar from './components/TopBar.svelte';
  import { cacheHistory, activityStatus, groupSteps, progressEnabled, saveProgress } from './activity-status.js';
  import Notes from './components/Notes.svelte';
  import SessionDrawer from './components/SessionDrawer.svelte';
  import SettingsPanel from './components/SettingsPanel.svelte';
  import MessageList from './components/MessageList.svelte';
  import { voiceText } from './voice.js';
  import { createSpeechPlayer } from './speech.js';
  import Composer from './components/Composer.svelte';
  import VoiceMode from './components/VoiceMode.svelte';
  import Modal from './components/Modal.svelte';
  import ProfileScreen from './components/ProfileScreen.svelte';
  import AppsScreen from './components/AppsScreen.svelte';
  import { apps } from './apps.js';
  import DownloadsScreen from './components/DownloadsScreen.svelte';
  import CodexLimits from './components/CodexLimits.svelte';
  import OpenCodeLimits from './components/OpenCodeLimits.svelte';
  import OrcarouterLimits from './components/OrcarouterLimits.svelte';
  import SpeakingPill from './components/SpeakingPill.svelte';
  import { mergeSwitches } from './agents.js';
  import { Capacitor, registerPlugin } from '@capacitor/core';
  const host = registerPlugin('Host');
  const share = registerPlugin('Share');

  let cached;
  try {
    cached = JSON.parse(localStorage.getItem('last-chat'));
    if (cached) {
      cached.history = cacheHistory(cached.history);
      localStorage.setItem('last-chat', JSON.stringify(cached));
    }
  } catch {
    cached = null;
    try { localStorage.removeItem('last-chat'); } catch {}
  }
  // Шторка поверх другого приложения (кнопка Power): голосовой режим с Secretary Agent.
  const launchParams = new URLSearchParams(location.search);
  const overlay = launchParams.has('overlay');
  const openSecretaryOnLaunch = overlay || launchParams.has('secretary');
  let requestedHost = launchParams.get('replyHost');
  const requestedReply = Number(launchParams.get('reply'));
  let replyTarget = openSecretaryOnLaunch && Number.isSafeInteger(requestedReply) && requestedReply > 0 ? requestedReply : null;
  if (replyTarget) {
    cached = null;
    const url = new URL(location.href);
    url.searchParams.delete('reply');
    url.searchParams.delete('replyHost');
    window.history.replaceState(null, '', url);
  }
  const useSessionUrl = !openSecretaryOnLaunch && !Capacitor.isNativePlatform();
  const sessionFromUrl = () => new URLSearchParams(location.search).get('session');
  const initialSession = useSessionUrl ? sessionFromUrl() : null;
  const overlayBridge = globalThis.SecretaryOverlay;
  // В шторке под пустым местом должно быть видно приложение, поверх которого её открыли.
  if (overlay) document.documentElement.style.background = document.body.style.background = 'transparent';
  let voiceMode = false, voiceKey = 0, voiceOpenedAt = performance.now();
  const voiceTimings = new Map();
  function finishVoiceTiming(id) {
    const timing = voiceTimings.get(id);
    if (!timing) return;
    voiceTimings.delete(id);
    const values = Object.fromEntries(['listening', 'end', 'recognized', 'event', 'audio'].map(key => [key, timing[key] == null ? null : Math.round(timing[key] - timing.press)]));
    console.info('Voice Call ms', values);
    if (connected) command({type:'voiceTiming', values});
  }
  function openVoiceMode() {
    voiceOpenedAt = performance.now();
    const secretary = sessions.find(s => s.secretary);
    if (secretary && selected !== secretary.id) select(secretary.id);
    appsOpen = drawerOpen = settingsOpen = renameOpen = profileOpen = false;
    voiceMode = true; voiceKey++;
  }
  if (openSecretaryOnLaunch || (useSessionUrl && initialSession === null)) {
    if (!cached?.sessions?.find(s => s.id === cached.selected)?.secretary) cached = null;
  } else if (initialSession !== null && initialSession !== String(cached?.selected)) {
    cached = null;
  }
  const resumed = takeUpdate(__SECRETARY_BUILD_ID__, new URL(location.href), () => sessionStorage);
  if (resumed) cached = resumed;
  let historyLoading = false, historyLoaded = false, historyHasMore = false, historyLoadingOlder = false, historyVersion = 0, historyToken = 0;
  // Тихий автоповтор без кнопки: при ошибке read повторяем с растущей паузой, спиннер сверху остаётся видимым.
  let historyRetryTimer = null, historyRetryAttempt = 0;
  let nodes = [], revoked = [], nodesReady = false, initialNodeId, profileMachines = false;
  let historyHost = cached?.replyHost;
  let sessions = cached?.sessions ?? [], history = cached?.history ?? [], queue = resumed?.queue ?? [], selected = cached?.selected ?? null, message = resumed?.draft ?? '', error = '', connected = false;
  let pendingApprovals = [], sessionUnavailable = false;
  if (cached) { historyLoaded = true; historyHasMore = cached.hasMore; }
  let voiceMessages = [], voiceModel = '', voiceStatus = '', videoInterval = '1', ttsEngine = '', speaking = false, playing = false, speechFinishedId = null;
  const speech = createSpeechPlayer(value => { speaking = value; }, AudioContext, value => { playing = value; });
  async function loadTtsEngine() {
    try { const response = await fetch('/settings/tts'); if (!response.ok) throw new Error(await response.text()); ttsEngine = (await response.json()).engine; }
    catch (err) { voiceStatus = `Не удалось загрузить настройку: ${err.message}`; }
  }
  async function saveTtsEngine(event) {
    const value = event.target.value;
    try { const response = await fetch('/settings/tts', {method:'PUT', body:value}); if (!response.ok) throw new Error(await response.text()); ttsEngine = value; voiceStatus = ''; }
    catch (err) { voiceStatus = `Не удалось сохранить настройку: ${err.message}`; event.target.value = ttsEngine; }
  }
  function stopSpeech() { speech.stop(); if (connected) command({type:'speechStop'}); }
  function micPress() { speech.unlock(); stopSpeech(); }
  function recordStart() { if (current?.secretary && connected) command({type:'speechWarm'}); }
  async function loadVideoInterval() {
    try { const response = await fetch('/settings/video'); if (!response.ok) throw new Error(await response.text()); videoInterval = (await response.json()).interval; }
    catch (err) { voiceStatus = `Не удалось загрузить настройку: ${err.message}`; }
  }
  async function saveVideoInterval(event) {
    const value = event.target.value;
    try { const response = await fetch('/settings/video', {method:'PUT', body:value}); if (!response.ok) throw new Error(await response.text()); videoInterval = value; voiceStatus = ''; }
    catch (err) { voiceStatus = `Не удалось сохранить настройку: ${err.message}`; event.target.value = videoInterval; }
  }
  async function loadVoiceModel() {
    try { const response = await fetch('/settings/voice'); if (!response.ok) throw new Error(await response.text()); voiceModel = (await response.json()).model; voiceStatus = ''; }
    catch (err) { voiceStatus = `Не удалось загрузить настройку: ${err.message}`; }
  }
  async function saveVoiceModel(event) {
    const value = event.target.value;
    try { const response = await fetch('/settings/voice', {method:'PUT', body:value}); if (!response.ok) throw new Error(await response.text()); voiceModel = value; voiceStatus = ''; }
    catch (err) { voiceStatus = `Не удалось сохранить настройку: ${err.message}`; event.target.value = voiceModel; }
  }
  let assistantStatus = '';
  async function requestAssistant() {
    try { assistantStatus = (await host.requestAssistantRole()).held ? 'Готово: удерживайте Power' : 'Выберите Secretary помощником в настройках'; }
    catch { assistantStatus = 'Обновите приложение'; }
  }
  let drawerOpen = false, settingsOpen = false, renameOpen = false, newName = '', images = [], preparing = [];
  const attachmentDrafts = new Map();
  let composer, shared = [], shareBusy = false, switching = false;
  async function loadShared() {
    try { shared = (await share.pending()).items; }
    catch (err) { error = `Не удалось получить общий контент: ${err.message}`; }
  }
  async function applyShared(item, secretary) {
    shareBusy = true;
    try {
      const files = await Promise.all(item.files.map(async file => {
        const response = await fetch(Capacitor.convertFileSrc(file.path));
        if (!response.ok) throw new Error(`Не удалось прочитать ${file.name}`);
        return new File([await response.blob()], file.name, {type:file.type});
      }));
      if (selected !== secretary.id) select(secretary.id);
      appsOpen = drawerOpen = settingsOpen = renameOpen = profileOpen = voiceMode = false;
      await tick();
      if (!composer) throw new Error('Поле ввода недоступно');
      if (item.text) { message += (message ? '\n' : '') + item.text; scheduleDraft(message); }
      if (files.length) composer.add(files);
      if (item.error) error = item.error;
      await share.acknowledge({id:item.id});
      await loadShared();
    } catch (err) { error = `Не удалось получить общий контент: ${err.message}`; shared = []; }
    finally { shareBusy = false; }
  }
  $: secretarySession = sessions.find(s => s.secretary);
  // Share.pending survives navigation. Only the receiving document may acknowledge it.
  $: if (!switching && shared.length && secretarySession && !shareBusy) applyShared(shared[0], secretarySession);
  let limitsOpen = false, limits = null, limitsStatus = '';
  let limitsRead = 0, resetKey = null, resetting = false, resetStatus = '';
  const pendingResetStorage = 'secretary:codex-reset-attempt';
  try { resetKey = sessionStorage.getItem(pendingResetStorage); } catch {}
  $: resetCount = limits?.rateLimitResetCredits?.availableCount;
  let opencodeLimits = null, opencodeLimitsStatus = '';
  let orcarouterLimits = null, orcarouterLimitsStatus = '';
  let profileOpen = false, appsOpen = false, downloadsOpen = false, instructionsDirty = false;
  let ownerName = '';
  let experimentalMode = false;
  let notesOpen = false, notesRevision = 0, notesCount = 0, notesBusy = false;
  async function loadOwner() {
    // Имя не критично: при ошибке остаётся нейтральный «Профиль».
    try { const response = await fetch('/settings/owner'); if (!response.ok) throw new Error(await response.text()); ownerName = (await response.json()).name || ''; }
    catch {}
  }
  let interruptStates = {};
  // Тихая отправка: очередь видна на самом сообщении, fallback-кнопка — только при проблеме.
  function setQueue(items) { queue = Array.isArray(items) ? items : []; }
  let messageReceipts = false;
  const delivery = createDelivery({supportsReceipts: () => messageReceipts, request: (value, timeout) => connection.request(value, timeout), fetch: (...args) => fetch(...args), onChange: items => { preparing = items; }, revoke: url => URL.revokeObjectURL(url)});
  const interruptFeedback = createInterruptFeedback({onChange: (id, state) => { interruptStates = {...interruptStates, [id]:state}; }});
  let lastInteraction = performance.now();
  function updateBlocked() {
    if (!connected || connection.pending || !sessionsReceived || !current || sessionUnavailable || !historyLoaded ||
        historyLoading || historyLoadingOlder || historyRetryTimer || !messageList || replyTarget) return true;
    if (voiceMode || speaking || playing || voiceMessages.length || composer?.busyForUpdate() ||
        drafts.busy || attachmentDrafts.size || images.length || preparing.length || shareBusy || shared.length ||
        Object.values(interruptStates).some(state => state?.pending)) return true;
    if (overlay || notesBusy || notesOpen || renameOpen || settingsOpen || profileOpen || sheetOpen ||
        appsOpen || downloadsOpen || drawerOpen || limitsOpen || resetting || pendingApprovals.length) return true;
    return document.hidden || !navigator.onLine || performance.now() - lastInteraction < 1200 ||
      document.activeElement?.matches('input, textarea, [contenteditable=true]') ||
      window.getSelection()?.type === 'Range' ||
      document.querySelector('iframe, dialog[open], [aria-modal="true"], input[type=password], button:active') ||
      [...document.querySelectorAll('audio,video')].some(media => !media.paused);
  }
  function updateSnapshot() {
    const position = messageList.readingPosition();
    return {
      selected, sessions, replyHost:historyHost, queue, draft:message, position,
      history:cacheHistory(position ? history : history.slice(-30)),
      hasMore:historyHasMore || (!position && history.length > 30),
      reports:[...reportState],
      back:returnToChat && {...returnToChat, history:cacheHistory(returnToChat.history), reportState:[...returnToChat.reportState]},
    };
  }
  const updates = createUpdateChecker({
    storage: () => sessionStorage,
    isBusy: updateBlocked,
    snapshot: updateSnapshot,
    prepare: prepareUpdate,
    currentVersion: __SECRETARY_BUILD_ID__,
    fetchVersion: async () => {
      const response = await fetch('/build-version.json', {cache:'no-store', signal:AbortSignal.timeout(10000)});
      if (response.status === 401) { localStorage.removeItem('last-chat'); location.assign('/?login'); }
      if (!response.ok) throw new Error('Version unavailable');
      return (await response.json()).version;
    },
    replace: version => {
      const url = new URL(location.href);
      url.searchParams.set('update', version);
      switchDocument(window, url, locked => {
        switching = locked;
        document.getElementById('app').inert = locked;
      });
    },
  });
  const connection = createConnection({
    url: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`,
    onOpen: () => { connected = true; apps.refresh(); notesRevision++; drafts.reconnect(); camera.reconnect(); if (selected !== null) loadHistory(selected, false, historyLoaded); updates.check(); },
    onClose: () => { replies.disconnect(); connected = nodesReady = false; sessionsReceived = false; messageReceipts = false; for (const id of voiceTimings.keys()) finishVoiceTiming(id); speech.stop(); interruptFeedback.disconnect(); },
    onMessage: handleMessage,
  });
  const replies = createReplyNotifications({
    request: value => connection.request(value, 15000),
    native: Capacitor.isNativePlatform(),
    open: cursor => {
      window.focus();
      replyTarget = cursor ?? null;
      openSecretary();
    },
  });
  // Commands whose only visible result is a broadcast (sessions, message) or an error.
  const command = value => connection.request(value).catch(err => { error = err.message; });
  const sendQueued = id => command({type:'sendQueued', id:selected, messageId:id});
  const decideApproval = (kind, id, approved, password) => connection.request({type:`${kind}${approved ? 'Approve' : 'Reject'}`, [kind === 'skill' ? 'skillId' : 'sudoId']:id, ...(password ? {password} : {})});
  function clearHistoryRetry() { if (historyRetryTimer) { clearTimeout(historyRetryTimer); historyRetryTimer = null; } }
  function scheduleHistoryRetry(id, older, sync) {
    clearHistoryRetry();
    const delay = retryDelay(historyRetryAttempt++);
    historyRetryTimer = setTimeout(() => {
      historyRetryTimer = null;
      if (selected !== id) return;
      if (older && !historyHasMore) { historyLoadingOlder = false; return; }
      loadHistory(id, older, sync);
    }, delay);
  }
  async function loadHistory(id, older = false, sync = false) {
    const token = ++historyToken;
    if (older) historyLoadingOlder = true;
    else historyLoading = true;
    try {
      if (older) {
        const page = await connection.request({type:'read', id, before: history[0]?.cursor}, 15000);
        if (token !== historyToken || selected !== id) return;
        history = mergeOlder(history, page.messages);
        setQueue(page.queue);
        historyHasMore = page.hasMore;
        historyLoaded = true;
        historyRetryAttempt = 0;
      } else if (!sync || history.length === 0) {
        // Открытие чата: грузим сразу окно 30 (две серверные страницы по 20 с дедупом),
        // показываются последние ~10, остальные — запас для быстрой прокрутки вверх.
        const first = await connection.request({type:'read', id}, 15000);
        if (token !== historyToken || selected !== id) return;
        setQueue(first.queue);
        let messages = first.messages.slice();
        let hasMore = first.hasMore;
        if (needsInitialTopup(messages, hasMore, HISTORY_INITIAL_LIMIT) && messages.length) {
          const second = await connection.request({type:'read', id, before: messages[0].cursor}, 15000);
          if (token !== historyToken || selected !== id) return;
          messages = mergeOlder(messages, second.messages);
          setQueue(second.queue ?? queue);
          hasMore = second.hasMore;
        }
        // Keep a continuous conversation between the clicked reply and the newest page.
        while (replyTarget && hasMore && messages[0]?.cursor > replyTarget) {
          const before = messages[0].cursor;
          const page = await connection.request({type:'read', id, before}, 15000);
          if (token !== historyToken || selected !== id) return;
          if (!(page.messages[0]?.cursor < before)) break;
          messages = mergeOlder(messages, page.messages);
          hasMore = page.hasMore;
        }
        history = mergeHistory(history, messages, undefined).messages;
        if (replyTarget && !history.some(m => m.cursor === replyTarget)) {
          replyTarget = null;
          error = 'Ответ из уведомления недоступен';
        }
        historyHasMore = hasMore;
        historyLoaded = true;
        historyVersion++;
        historyRetryAttempt = 0;
      } else {
        const lastCursor = resumeCursor ?? history.at(-1)?.cursor;
        const page = await connection.request({type:'read', id}, 15000);
        if (token !== historyToken || selected !== id) return;
        // While reading an older row, bridge the gap left by a full page of new messages.
        let batch = page;
        const pages = [page.messages];
        while (resumeCursor !== undefined && batch.hasMore && batch.messages[0]?.cursor > lastCursor) {
          const before = batch.messages[0].cursor;
          batch = await connection.request({type:'read', id, before}, 15000);
          if (token !== historyToken || selected !== id) return;
          if (!batch.messages.length || batch.messages[0].cursor >= before) break;
          pages.push(batch.messages.filter(m => m.cursor >= lastCursor));
        }
        resumeCursor = undefined;
        const merged = mergeHistory(history, pages.reverse().flat(), lastCursor);
        history = merged.messages; setQueue(batch.queue);
        if (!merged.overlap) { historyHasMore = batch.hasMore; historyVersion++; }
        historyLoaded = true;
        historyRetryAttempt = 0;
      }
    } catch (err) {
      if (token !== historyToken || selected !== id) return;
      // Офлайн/разрыв: молча ждём переподключения (onOpen позовёт sync-загрузку), лишних повторов нет.
      if (err.disconnected) return;
      scheduleHistoryRetry(id, older, sync);
    }
    finally {
      // Во время паузы автоповтора спиннер остаётся: догрузка выглядит как обычная фоновая подгрузка.
      if (token === historyToken && !historyRetryTimer) {
        if (older) historyLoadingOlder = false;
        else historyLoading = false;
      }
    }
  }
  const drafts = createDrafts({request: value => connection.request(value), selected: () => selected, setText: text => { message = text; }, onError: value => { error = value; }});
  const scheduleDraft = drafts.schedule;
  function sessionHref(id) {
    const url = new URL(location.href);
    for (const key of ['overlay', 'secretary', 'reply', 'replyHost']) url.searchParams.delete(key);
    if (id == null || sessions.find(s => s.id === id)?.secretary) url.searchParams.delete('session');
    else url.searchParams.set('session', id);
    return url.href;
  }
  function setSessionUrl(id, method) {
    if (!useSessionUrl) return;
    const href = sessionHref(id);
    if (href !== location.href) window.history[method](null, '', href);
  }
  let workingSheet, sheetOpen = false, editorOpen = false, messageList;
  let returnToChat = resumed?.back && {...resumed.back, reportState:new Map(resumed.back.reportState)};
  let resumeCursor = resumed?.position ? history.at(-1)?.cursor : undefined;
  let reportState = new Map(resumed?.reports);
  $: working = sessions.filter(s => !s.secretary && s.status === 'running');
  function openWorkingThread(id) {
    if (selected === id) return;
    if (current?.secretary && historyLoaded) {
      returnToChat = {id:selected, history, historyHasMore, reportState, position:messageList?.readingPosition()};
    }
    select(id);
  }

  function select(id, urlMethod = 'pushState') {
    if (id == null) return;
    sessionUnavailable = false;
    if (!sessions.some(s => s.id === id && s.secretary)) replyTarget = null;
    setSessionUrl(id, urlMethod);
    if (selected !== id) {
      if (selected !== null) drafts.save(selected);
      if (selected !== null && images.length) attachmentDrafts.set(selected, images);
      images = attachmentDrafts.get(id) ?? [];
      attachmentDrafts.delete(id);
      clearHistoryRetry(); historyRetryAttempt = 0;
      history = []; setQueue([]); message = '';
      selected = id;
      drafts.select(id);
    }
    historyLoaded = false; historyHasMore = false; historyLoading = false; historyLoadingOlder = false; historyRetryAttempt = 0; drawerOpen = false;
    resumeCursor = undefined;
    if (returnToChat?.id === id) {
      const saved = returnToChat;
      returnToChat = null;
      reportState = saved.reportState;
      history = saved.history;
      if (saved.position) resumeCursor = history.at(-1)?.cursor;
      historyVersion++;
      historyHasMore = saved.historyHasMore;
      historyLoaded = true;
      if (saved.position != null) tick().then(() => { if (selected === id) messageList?.restorePosition(saved.position); });
      loadHistory(id, false, true);
    } else {
      reportState = new Map();
      loadHistory(id);
    }
  }
  let sessionsReceived = false;
  function restoreSessionFromUrl() {
    if (!sessionsReceived) return;
    const requested = useSessionUrl ? sessionFromUrl() : null;
    const target = requested !== null
      ? sessions.find(s => String(s.id) === requested)
      : sessions.find(s => useSessionUrl ? s.secretary : s.id === selected);
    const fallback = sessions.find(s => s.secretary) ?? sessions[0];
    const id = (target ?? fallback)?.id;
    if (id !== undefined) {
      if (id !== selected) {
        settingsOpen = false;
        select(id, 'replaceState');
      } else {
        setSessionUrl(id, 'replaceState');
      }
    }
    if (requested !== null && !target) sessionUnavailable = true;
  }
  let openSecretaryPending = false;
  function openSecretary() {
    workingSheet?.close();
    returnToChat = null;
    downloadsOpen = appsOpen = drawerOpen = settingsOpen = renameOpen = profileOpen = voiceMode = notesOpen = limitsOpen = false;
    const secretary = sessions.find(s => s.secretary);
    openSecretaryPending = !secretary;
    if (secretary) select(secretary.id);
  }
  const camera = createCamera({request: value => connection.request(value), connected: () => connected});
  function handleMessage(msg) {
    if (msg.type === 'approvals') pendingApprovals = msg.approvals || [];
    if (msg.type === 'experimentalMode') { experimentalMode = msg.enabled === true; return; }
    if (msg.type === 'secretary_reply' || msg.type === 'replySeen') replies.receive(msg);
    if (msg.type === 'hello') {
      experimentalMode = msg.experimentalMode === true;
      if (historyHost !== msg.replyHost) {
        // Cursors are local to a database. Never merge cached rows into another Host.
        if (historyHost !== undefined) replyTarget = null;
        returnToChat = null;
        resumeCursor = undefined;
        if (resumed && historyHost === resumed.replyHost) {
          message = '';
          reportState = new Map();
        }
        historyHost = msg.replyHost;
        history = [];
        historyLoaded = historyHasMore = false;
        historyVersion++;
        setQueue([]);
        try { localStorage.removeItem('last-chat'); } catch {}
      }
      if (requestedHost && requestedHost !== msg.replyHost) replyTarget = null;
      requestedHost = null;
      replies.receive(msg);
      messageReceipts = msg.messageReceipts === 1;
      return;
    }
    if (camera.receive(msg)) return;
    drafts.receive(msg, document.activeElement?.id === 'message');
    if (msg.type === 'apps_changed' || (msg.type === 'message' && msg.message.preview?.id)) apps.refresh();
    if (shouldReloadNotes(msg, selected, current?.secretary)) notesRevision++;
    if (msg.type === 'speech_start') speech.start();
    if (msg.type === 'speech_event' && voiceTimings.has(msg.voiceTimingId)) voiceTimings.get(msg.voiceTimingId).event ??= performance.now();
    if (msg.type === 'speech_audio' && speech.audio(msg.data, msg.rate)) {
      const timing = voiceTimings.get(msg.voiceTimingId);
      if (timing) { timing.audio = performance.now(); finishVoiceTiming(msg.voiceTimingId); }
    }
    if (['speech_done', 'speech_cancel', 'speech_error'].includes(msg.type)) { speechFinishedId = msg.voiceTimingId; finishVoiceTiming(msg.voiceTimingId); }
    if (msg.type === 'speech_done') speech.done();
    if (msg.type === 'speech_cancel') speech.stop();
    if (msg.type === 'speech_error') { speech.stop(); error = msg.message; }
    if (msg.type === 'nodes') {
      nodes = msg.nodes;
      revoked = msg.revoked ?? [];
      nodesReady = true;
    }
    if (msg.type === 'sessions') {
      sessions = msg.sessions;
      sessionsReceived = true;
      if (openSecretaryPending && sessions.some(s => s.secretary)) openSecretary();
      restoreSessionFromUrl();
    }
    if (msg.type === 'message' && msg.sessionId === selected && isNewLiveMessage(history, msg.message)) history = [...history, msg.message];
    if (msg.type === 'queue' && msg.sessionId === selected) setQueue(msg.items);
    if (msg.type === 'interrupt_result') interruptFeedback.result(msg.sessionId, msg.requestId, msg.outcome);
    if (msg.type === 'error') error = msg.message;
  }
  async function submit(immediate = false, video = null) {
    if (!current || readOnly || (video && sessions.find(s => s.id === video.id)?.node_id != null)) return;
    const attachments = remote ? [] : images;
    if (!connected || (!video && !message.trim() && !attachments.length)) return;
    if (!video && message.trim() === '/compact') {
      if (attachments.length) { error = 'Команду /compact нельзя отправить с вложениями'; return; }
      if (current?.status === 'running') { error = 'Сессия работает'; return; }
      const id = selected;
      try { await connection.request({type:'compact', id}); if (selected === id && message.trim() === '/compact') { message = ''; scheduleDraft(''); } } catch (err) { error = err.message; }
      return;
    }
    const sent = video ? {id:crypto.randomUUID(), sessionId:video.id, text:'', images:[video], immediate} : {id:crypto.randomUUID(), sessionId:selected, text:message, images:attachments, immediate};
    if (!video) { message = ''; if (!remote) images = []; scheduleDraft(''); }
    if (!interruptStates[sent.sessionId]?.pending) interruptFeedback.clear(sent.sessionId);
    await delivery.send(sent);
  }
  function restorePreparing(id) {
    if (message.trim() || images.length) return;
    if (preparing.find(item => item.id === id)?.transcribe &&
        !confirm('Вернуть вложения и подпись в поле ввода? Голосовая запись удалится. Чтобы сохранить её, нажмите «Отмена», затем «Повторить».')) return;
    const item = delivery.restore(id);
    if (!item) return;
    message = item.text; images = item.images; scheduleDraft(message);
  }
  async function transcribe(item) {
    const wav = await item.wav;
    if (!wav) throw new Error('Не услышал речь');
    const response = await fetch('/voice', {method:'POST', headers:{'Content-Type':'audio/wav'}, body:wav, signal:AbortSignal.timeout(180000)});
    if (!response.ok) throw new Error(await response.text());
    const {text} = await response.json();
    if (item.timing) item.timing.recognized = performance.now();
    if (!text?.trim()) throw new Error('Речь не распознана');
    return voiceText([item.text, text].filter(Boolean).join('\n\n'), item.seconds);
  }
  // Запись хранится в памяти, пока её текст не принят: при ошибке её можно отправить повторно.
  async function sendVoice(item) {
    if (item.images?.length) {
      return delivery.send({id:item.key, sessionId:item.id, images:item.images, text:item.text ?? '', immediate:false, transcribe:() => transcribe(item)});
    }
    if (item.kind === 'voice') voiceMessages = voiceMessages.map(v => v.key === item.key ? {...v, error:''} : v);
    else voiceMessages = [...voiceMessages, {...item, kind:'voice', error:'', afterCursor: item.id === selected ? (history.at(-1)?.cursor ?? 0) : 0}];
    try {
      const delivered = await delivery.submit(item.id, item.key, async () => {
        const text = await transcribe(item);
        if (item.timing) voiceTimings.set(item.key, item.timing);
        return {text, voice:item.speech === true, immediate:item.immediate === true, voiceTimingId:item.timing ? item.key : undefined};
      });
      if (!delivered) return;
      voiceMessages = voiceMessages.filter(v => v.key !== item.key);
    } catch (err) {
      if (item.timing) { if (!voiceTimings.has(item.key)) voiceTimings.set(item.key, item.timing); finishVoiceTiming(item.key); }
      voiceMessages = voiceMessages.map(v => v.key === item.key ? {...v, error:deliveryError(err)} : v);
    }
  }
  function saveSettings({harness, model, reasoning}) { command({type:'settings', id:selected, harness, model, reasoning}); settingsOpen = false; }
  function stop() { command({type:'stop', id:selected}); }
  async function interrupt() {
    stopSpeech();
    if (!current?.status || current.status !== 'running' || !connected || interruptStates[selected]?.pending) return;
    const id = selected, requestId = crypto.randomUUID();
    interruptFeedback.start(id, requestId);
    try { interruptFeedback.ack(id, requestId, (await connection.request({type:'interrupt', id, requestId})).accepted); }
    catch (err) { if (!err.disconnected) interruptFeedback.fail(id, requestId, err.message); }
  }
  function setHidden(session, hidden) { if (connected) { error = ''; command({type:'visibility', id:session.id, hidden}); } }
  function openSettings() { initialNodeId = undefined; settingsOpen = true; }
  function newThread(nodeId) {
    profileOpen = false;
    initialNodeId = nodeId;
    settingsOpen = true;
  }
  function openRename() { newName = title; settingsOpen = false; renameOpen = true; }
  function rename() { if (!connected || !newName.trim()) return; error = ''; command({type:'rename', id:selected, name:newName}); renameOpen = false; }
  async function createThread({harness, model, reasoning, name, folder, nodeId}) {
    if (!current) return;
    try {
      const {id} = await connection.request({type:'create', harness, model, reasoning, folder:folder.trim(), nodeId});
      if (name.trim()) await connection.request({type:'rename', id, name});
      settingsOpen = false; select(id);
    } catch (err) { error = err.message; }
  }
  function openProfile(machines = false) { profileMachines = machines; drawerOpen = false; profileOpen = true; loadVoiceModel(); loadTtsEngine(); }
  async function loadLimits() {
    const read = ++limitsRead;
    try {
      const response = await fetch('/codex/limits', { signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(await response.text());
      const result = await response.json();
      if (read === limitsRead) { limits = result; limitsStatus = ''; }
    } catch (err) {
      if (read === limitsRead) limitsStatus = `Не удалось загрузить: ${err.message || err}`;
    }
  }
  async function resetCodexLimits() {
    if (resetting) return;
    if (!resetKey) {
      if (!Number.isSafeInteger(resetCount) || resetCount <= 0 || !confirm('Потратить один ручной сброс лимитов Codex?')) return;
      const key = crypto.randomUUID();
      try {
        sessionStorage.setItem(pendingResetStorage, key);
        resetKey = key;
      } catch {
        resetStatus = 'Не удалось сохранить ключ попытки. Сброс не отправлен.';
        return;
      }
    }
    resetting = true; resetStatus = '';
    try {
      const response = await fetch('/codex/limits/reset', { method: 'POST', headers: { 'Idempotency-Key': resetKey }, signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error();
      const { outcome } = await response.json();
      const message = {
        reset: 'Лимиты Codex сброшены.',
        alreadyRedeemed: 'Этот сброс уже выполнен.',
        noCredit: 'Доступные ручные сбросы закончились.',
        nothingToReset: 'Сейчас нет лимитов Codex, которые можно сбросить.',
      }[outcome];
      if (!message) throw new Error();
      sessionStorage.removeItem(pendingResetStorage);
      resetStatus = message;
      resetKey = null;
    } catch {
      resetStatus = 'Codex не подтвердил результат. Можно повторить запрос с тем же ключом.';
    } finally {
      limits = null; limitsStatus = '';
      await loadLimits();
      resetting = false;
    }
  }
  function openLimits() {
    drawerOpen = false; limitsOpen = true; limits = null; limitsStatus = ''; opencodeLimits = null; opencodeLimitsStatus = '';
    orcarouterLimits = null; orcarouterLimitsStatus = '';
    refreshLimits();
  }
  function refreshLimits() { loadLimits(); loadOpencodeLimits(); loadOrcarouterLimits(); }
  async function loadOpencodeLimits() {
    try {
      const response = await fetch('/opencode/limits');
      if (!response.ok) throw new Error(await response.text());
      opencodeLimits = await response.json(); opencodeLimitsStatus = '';
    } catch (err) { opencodeLimitsStatus = `Не удалось загрузить: ${err.message || err}`; }
  }
  async function loadOrcarouterLimits() {
    try {
      const response = await fetch('/orcarouter/limits');
      if (!response.ok) throw new Error(await response.text());
      orcarouterLimits = await response.json(); orcarouterLimitsStatus = '';
    } catch (err) { orcarouterLimitsStatus = `Не удалось загрузить: ${err.message || err}`; }
  }
  let showProgress = progressEnabled();
  let resumedProgress;
  function changeProgress(value) {
    // A snapshot cannot tell whether an earlier tool is still active. Wait for fresh progress.
    if (value && current?.status === 'running') {
      resumedProgress = {id:selected, since:current.runningSince, through:history.at(-1)?.cursor ?? 0};
    }
    showProgress = value;
    if (!saveProgress(value)) error = 'Настройка действует до перезагрузки. Хранилище браузера недоступно.';
  }
  $: runningHere = connected && sessionsReceived && historyLoaded && !historyLoading && current?.status === 'running';
  $: resumeThrough = runningHere && resumedProgress?.id === selected && resumedProgress.since === current.runningSince
    ? resumedProgress.through : 0;
  $: visibleHistory = resumeThrough ? history.filter(item =>
    item.cursor <= (current.runningSince ?? 0) || item.cursor > resumeThrough ||
    !['step', 'stepResult', 'stepEnd', 'writing', 'thinking'].includes(item.kind)) : history;
  $: progressText = showProgress && runningHere && (!resumeThrough || history.at(-1)?.cursor > resumeThrough) ? activityStatus(history, current?.runningSince) : '';
  // Queued messages are not accepted by the agent yet, so they come after history.
  // Оптимистично: очередь — то же своё сообщение, статус тихо на нём самом.
  // Общий индикатор хода прячем, пока есть неотправленное: иначе «В очереди» + «Пишет ответ…» спорят.
  $: groupedHistory = groupSteps(insertVoices(mergeSwitches(mergeApprovals(visibleHistory, pendingApprovals)).map(m => ({...m, images:[...(m.images || []), ...(m.files || [])], key:`${selected}:${m.cursor}`})), voiceMessages.filter(item => item.id === selected)), showProgress, runningHere, current?.runningSince);
  $: preparingHere = preparing.filter(item => item.sessionId === selected);
  $: pending = splitQueue(queue, current?.status);
  $: pendingHere = pending.waiting.length + preparingHere.length;
  $: messages = [

    ...(experimentalMode && current?.secretary ? groupedHistory.filter(m => m.kind !== 'steps') : groupedHistory),
    ...pending.reports,
    ...preparingHere.map(item => ({...item, kind:'preparing', key:`preparing:${item.id}`})),
    ...(progressText && shouldShowActivity({sessionStatus:current?.status, live:!!groupedHistory.at(-1)?.live, pendingCount:pendingHere}) ? [{kind:'activity', text:progressText, key:`${selected}:activity`}] : []),
  ];
  const userKinds = ['user', 'voice', 'preparing', 'cancelled', 'uncertain'];
  $: turn = messages.slice(Math.max(0, messages.findLastIndex(m => userKinds.includes(m.kind))));
  $: if (historyLoaded && selected !== null) {
    try { localStorage.setItem('last-chat', JSON.stringify({replyHost:historyHost, selected, sessions, history:cacheHistory(history.slice(-30)).map(m => ({...m, images:m.images?.filter(image => !image.video || image.video.time === 0)})), hasMore:historyHasMore || history.length > 30})); } catch { localStorage.removeItem('last-chat'); }
  }
  $: current = sessions.find(s => s.id === selected);
  $: remote = current?.node_id != null;
  $: node = nodes.find(n => n.id === current?.node_id);
  $: readOnly = remote && (!nodesReady || !node);
  $: lostAccess = remote && revoked.some(n => n.id === current.node_id);
  $: ready = connected && nodesReady && node?.online && node.harnesses.includes(current.harness);
  $: voiceProps = {turn, sessionId:selected, running:current?.status === 'running', processing:voiceMessages.some(item => item.id === selected && item.speech && !item.error), speaking:playing, speechFinishedId, connected, openedAt:voiceOpenedAt, onstart:() => { micPress(); recordStart(); }, onvoice:item => sendVoice({...item, speech:true}), onphoto:image => connection.request({type:'send', id:selected, text:'Снимок с камеры', images:[image]}), oncamera:camera.set, onscreenshot:overlayBridge?.screenshot ? async () => { const data = await overlayBridge.screenshot(); if (!data) throw new Error('Снимок экрана недоступен'); await connection.request({type:'send', id:selected, text:'Экран на момент нажатия Power', images:[{type:'image/jpeg', data}]}); } : undefined, onstopspeech:stopSpeech};
  $: readingSecretary = current?.secretary && !editorOpen && !sheetOpen && !drawerOpen && !settingsOpen && !renameOpen && !limitsOpen && !notesOpen;
  $: title = current?.name || (current?.secretary ? 'Secretary' : `Сессия #${selected}`);

  // Высота поля ввода и высота экранной клавиатуры (iOS не сжимает layout viewport, поэтому берём visualViewport).
  let composerHeight = 0, keyboard = 0, chatViewport;
  $: if (chatViewport) keyboard = keyboardInset({ viewport: window.visualViewport, container: chatViewport, activeElement: document.activeElement });
  onMount(() => {
    loadVideoInterval();
    loadOwner();
    if (resumed?.position) messageList?.restorePosition(resumed.position);
    const interaction = () => { lastInteraction = performance.now(); };
    const events = ['pointerdown', 'pointerup', 'keydown', 'input', 'scroll', 'wheel'];
    for (const name of events) document.addEventListener(name, interaction, {capture:true, passive:true});
    connection.connect();
    let shareListener;
    if (Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('Share')) {
      share.addListener('received', loadShared).then(listener => { shareListener = listener; loadShared(); });
    }
    const reconnect = () => { if (document.visibilityState === 'visible') { connection.connect(); updates.check(); } };
    const updateTimer = setInterval(() => { if (document.visibilityState === 'visible') updates.check(); }, 5000);
    if (useSessionUrl) window.addEventListener('popstate', restoreSessionFromUrl);
    window.addEventListener('online', reconnect);
    document.addEventListener('visibilitychange', reconnect);
    const vv = window.visualViewport;
    // При удалении активной кнопки focusout срабатывает внутри обновления Svelte.
    const update = () => queueMicrotask(() => {
      keyboard = keyboardInset({ viewport: vv, container: chatViewport, activeElement: document.activeElement });
    });
    if (vv) { vv.addEventListener('resize', update); vv.addEventListener('scroll', update); }
    window.addEventListener('resize', update);
    document.addEventListener('focusin', update);
    document.addEventListener('focusout', update);
    update();
    return () => {
      for (const name of events) document.removeEventListener(name, interaction, true);
      replies.destroy(); shareListener?.remove(); clearInterval(updateTimer); clearHistoryRetry(); updates.stop(); interruptFeedback.dispose(); connection.stop(); window.removeEventListener('popstate', restoreSessionFromUrl); window.removeEventListener('online', reconnect); document.removeEventListener('visibilitychange', reconnect); window.removeEventListener('resize', update); document.removeEventListener('focusin', update); document.removeEventListener('focusout', update); vv?.removeEventListener('resize', update); vv?.removeEventListener('scroll', update); };
  });
</script>

<svelte:head><title>Secretary</title></svelte:head>

{#if overlay}
  <VoiceMode variant="sheet" {...voiceProps} onclose={() => overlayBridge?.close()} onopenapp={() => overlayBridge?.openApp()} />
{:else if voiceMode}
  {#key voiceKey}<VoiceMode variant="full" {...voiceProps} onclose={() => (voiceMode = false)} />{/key}
{:else if appsOpen}
  <AppsScreen onback={() => (appsOpen = false)} />
{:else if downloadsOpen}
  <DownloadsScreen onback={() => (downloadsOpen = false)} />
{:else if profileOpen}
  <ProfileScreen {nodes} initialMachines={profileMachines} onthread={newThread}
    {showProgress} onchangeprogress={changeProgress}
    {connected}
    request={value => connection.request(value)}
    {ttsEngine}
    {voiceModel}
    {videoInterval}
    {voiceStatus}
    {assistantStatus}
    {sessions}
    {ownerName}
    {experimentalMode}
    onexperimentalchange={enabled => command({type:'setExperimentalMode', enabled})}
    secretary={sessions.find(s => s.secretary)}
    bind:dirty={instructionsDirty}
    onback={() => { profileOpen = false; drawerOpen = profileMachines; }}
    onownerchange={name => (ownerName = name)}
    onsaveTtsEngine={saveTtsEngine}
    onsaveVoiceModel={saveVoiceModel}
    onsaveVideoInterval={saveVideoInterval}
    onrequestAssistant={requestAssistant}
    onresetHost={() => { if (confirm('Сбросить адрес Host и забыть вход?')) host.reset(); }}
  />
{:else}
  <div class="flex h-dvh flex-col bg-neutral-950 text-neutral-200">
    <WorkingSheet bind:this={workingSheet} onvisibility={value => sheetOpen = value} {working} {sessions} onselect={openWorkingThread} />
    <TopBar
      {title}
      status={remote ? (ready && current.status === 'running' ? 'Работает' : '') : ''}
      machine={remote ? machineLabel(current.node_id, nodes, connected && nodesReady, revoked) : ''}
      {ready}
      working={working.length}
      onworking={() => workingSheet.open()}
      {connected}
      onmenu={() => (drawerOpen = true)}
      oncall={openVoiceMode}
      {notesCount}
      onnotes={() => (notesOpen = !notesOpen)}
      onsettings={openSettings}
    />

    {#if remote || (current && !current.secretary && nodes.length)}
      <div class="break-words bg-neutral-900 px-4 py-2 text-xs text-neutral-300">
        <details class="group">
          <summary class="flex min-w-0 cursor-pointer items-center gap-2">
            <span class="shrink-0 text-neutral-400">{remote ? 'Папка' : 'Host'}</span>
            <code class="min-w-0 flex-1 truncate group-open:hidden" dir="rtl"><bdi>{current.folder}</bdi></code>
            <span class="text-neutral-400 group-open:hidden">⌄</span>
            <span class="hidden text-neutral-400 group-open:inline">Скрыть путь</span>
          </summary>
          <code class="block max-h-24 select-text overflow-auto break-all py-1">{current.folder}</code>
        </details>
        {#if lostAccess}
          <p class="mt-1 text-amber-300">Этот тред доступен только для чтения. Задания из очереди не будут запущены.</p>
        {:else if remote && connected && nodesReady && !node}
          <p class="mt-1 text-amber-300">Машина недоступна. Отправка отключена.</p>
        {:else if remote && connected && nodesReady && !node.online}
          <p class="mt-1 text-amber-300">Задания запустятся автоматически, когда {node.name} подключится. До запуска их можно отменить.</p>
        {:else if remote && connected && nodesReady && !ready}
          <p class="mt-1 text-amber-300">{current.harness} недоступен. Задания в очереди запустятся автоматически, когда агент станет доступен.</p>
        {/if}
      </div>
    {/if}
    <Notes open={notesOpen} sessionId={selected} secretary={!!current?.secretary} {connection} {connected} onbusy={busy => notesBusy = busy} revision={notesRevision} oncount={count => notesCount = count} onclose={() => (notesOpen = false)} />
    <Modal open={renameOpen} title="Переименовать чат" onclose={() => (renameOpen = false)}>
      <form class="flex flex-col gap-4" onsubmit={e => { e.preventDefault(); rename(); }}>
        <label class="flex flex-col gap-2 text-sm">Название чата
          <input class="field" bind:value={newName} maxlength="100" required />
        </label>
        <div class="flex justify-end gap-2">
          <button type="button" class="btn-ghost" onclick={() => (renameOpen = false)}>Отмена</button>
          <button class="btn" disabled={!connected || !newName.trim()}>Сохранить</button>
        </div>
      </form>
    </Modal>

    <Modal open={settingsOpen} title={current?.secretary ? 'Secretary Agent' : 'Настройки чата'} onclose={() => (settingsOpen = false)}>
      {#if current}{#key selected}<SettingsPanel {initialNodeId} {nodes} session={current} {connected} onsave={saveSettings} onstop={stop} oncreate={createThread} onrename={openRename} />{/key}{/if}
    </Modal>

    <Modal open={limitsOpen} title="Лимиты" wide onrefresh={refreshLimits} onclose={() => (limitsOpen = false)}>
      <div class="flex flex-col gap-3">
        <section class="flex min-w-0 flex-col gap-3 rounded-xl border border-neutral-800/80 bg-neutral-900/40 p-4">
          <div class="flex items-baseline justify-between gap-3">
            <h3 class="text-sm font-semibold text-neutral-100">Codex</h3>
            <span class="text-xs text-neutral-500">Лимиты подписки</span>
          </div>
          <CodexLimits {limits} status={limitsStatus} onrefresh={loadLimits} {resetCount} {resetting} retryReset={!!resetKey} {resetStatus} onreset={resetCodexLimits} />
        </section>
        <section class="flex min-w-0 flex-col gap-3 rounded-xl border border-neutral-800/80 bg-neutral-900/40 p-4">
          <div class="flex items-baseline justify-between gap-3">
            <h3 class="text-sm font-semibold text-neutral-100">OpenCode</h3>
            <span class="text-xs text-neutral-500">Лимиты Go</span>
          </div>
          <OpenCodeLimits limits={opencodeLimits} status={opencodeLimitsStatus} onrefresh={loadOpencodeLimits} />
        </section>
        <section class="flex min-w-0 flex-col gap-3 rounded-xl border border-neutral-800/80 bg-neutral-900/40 p-4">
          <div class="flex items-baseline justify-between gap-3">
            <h3 class="text-sm font-semibold text-neutral-100">OrcaRouter</h3>
            <span class="shrink-0 text-xs text-neutral-500">Баланс</span>
          </div>
          <OrcarouterLimits limits={orcarouterLimits} status={orcarouterLimitsStatus} onrefresh={loadOrcarouterLimits} />
        </section>
      </div>
    </Modal>

    {#if sessionUnavailable || error}
      <p role="alert" class="border-b border-neutral-900 px-4 py-2 text-center text-sm text-red-400">{error || 'Сессия недоступна'}</p>
    {/if}

    <div bind:this={chatViewport} class="relative flex min-h-0 flex-1 flex-col">
      {#key historyVersion}
        <MessageList onsendQueued={remote && !ready ? null : sendQueued} bind:this={messageList} {reportState} {replyTarget} onlocated={() => replyTarget = null} onseen={readingSecretary ? replies.seen : null}
          ondecide={decideApproval} {messages} {sessions} {historyLoaded} {historyLoading} {connected} historyHasMore={historyHasMore} {historyLoadingOlder} onloadOlder={() => loadHistory(selected, true)} bottomInset={composerHeight + keyboard} onselect={select} onrestorePreparing={restorePreparing} onretryPreparing={delivery.retry} ondiscardPreparing={delivery.discard} restoreDisabled={!!message.trim() || !!images.length} onretryVoice={sendVoice} oncancelVoice={item => { delivery.forget(item.key); voiceMessages = voiceMessages.filter(v => v.key !== item.key); }} />
      {/key}

      <div bind:offsetHeight={composerHeight} style:bottom="{keyboard}px" class="pointer-events-none absolute inset-x-0 z-10 bg-linear-to-t from-neutral-950 from-60% to-transparent pt-6">
        <div class="pointer-events-auto">
          {#if interruptStates[selected]?.message}<p role="status" aria-live="polite" class="mx-auto max-w-3xl px-4 text-sm text-neutral-400">{interruptStates[selected].message}</p>{/if}
          {#if speaking && current?.secretary}
            <SpeakingPill onstop={stopSpeech} />
          {/if}
          {#if lostAccess}
            <div class="bg-neutral-950 p-3 text-center">
              <button class="btn" disabled={!connected} onclick={() => openProfile(true)}>Подключить машину заново</button>
              <button class="btn-ghost" disabled={!connected} onclick={() => newThread(null)}>Создать новый тред</button>
            </div>
          {:else}
          {#if pending.waiting.length}
            {#key selected}
              <QueuePanel items={pending.waiting} offline={remote && !ready} oncancelQueued={id => command({type:'cancelQueued', id:selected, messageId:id})} {connected} {keyboard} onsendQueued={sendQueued} />
            {/key}
          {/if}
          <Composer oneditor={open => editorOpen = open} {remote} loadReferences={(id, query) => connection.request({type:'references', id, query}).then(result => result.references)} sessionHarness={current?.harness} sessionFolder={current?.folder} loadCommands={id => connection.request({type:'slashCommands', id}).then(result => result.commands)} bind:this={composer} {videoInterval} bind:value={message} bind:images disabled={!connected || !current || readOnly} stopDisabled={!connected || !!interruptStates[selected]?.pending} running={current?.status === 'running'} sessionId={selected} oninput={scheduleDraft} onsubmit={submit} oninterrupt={interrupt} onvoice={sendVoice} onvideo={video => submit(false, video)} />
          {/if}
        </div>
      </div>
    </div>


    <SessionDrawer {sessionHref} {nodes} open={drawerOpen} {sessions} {selected} {connected} {ownerName} onhide={s => setHidden(s, true)} onrestore={s => setHidden(s, false)} onselect={select} onclose={() => (drawerOpen = false)} onprofile={() => openProfile()} onmachines={() => openProfile(true)} {revoked} onlimits={openLimits} onapps={() => { drawerOpen = false; appsOpen = true; }} ondownloads={() => { drawerOpen = false; downloadsOpen = true; }} />
  </div>
{/if}
