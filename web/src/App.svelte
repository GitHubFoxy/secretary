<script>
  import { onMount, tick } from 'svelte';
  import { createReplyNotifications } from './browser-notifications.js';
  import { createStreamAsr } from './stream-asr.js';
  import { realtimeTransport } from './realtime-transport.js';
  import { createConnection } from './connection.js';
  import { createDelivery, deliveryError } from './delivery.js';
  import { createDrafts } from './drafts.js';
  import { createCamera } from './camera.js';
  import { mergeHistory, insertVoices, mergeApprovals, receiveMessage, deliveryRows, uniqueMessages } from './history.js';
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
  import VoiceChatAction, { chatText, chatTargets } from './components/VoiceChatAction.svelte';
  import LiveProposal from './components/LiveProposal.svelte';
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
  // One hosted origin can serve different accounts in the same browser.
  const cacheChat = import.meta.env.VITE_HOSTED !== '1';
  try {
    if (!cacheChat) localStorage.removeItem('last-chat');
    else {
      const snapshot = JSON.parse(localStorage.getItem('last-chat'));
      if (snapshot?.history?.every(m => Number.isSafeInteger(m.cursor))) cached = {...snapshot, history:cacheHistory(snapshot.history)};
    }
  } catch {}
  // Шторка поверх другого приложения (кнопка Power): голосовой режим с Secretary Agent.
  const launchParams = new URLSearchParams(location.search);
  const loadDevice = import.meta.env.MODE === 'voice-preview' ? () => import('../browser-tests/VoiceDevice.svelte') : null;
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
  let voiceMode = overlay, callView = overlay ? 'panel' : 'full', speechError = '', voiceOpenedAt = performance.now();
  const voiceTimings = new Map();
  function finishVoiceTiming(id) {
    const timing = voiceTimings.get(id);
    if (!timing) return;
    voiceTimings.delete(id);
    const values = Object.fromEntries(['listening', 'end', 'recognized', 'event', 'audio'].map(key => [key, timing[key] == null ? null : Math.round(timing[key] - timing.press)]));
    console.info('Voice Call ms', values);
    if (connected) command({type:'voiceTiming', values});
  }
  let activeCall = null, proposal = null;
  const seenProposals = new Set();

  async function decideProposal(item, decision) {
    if (proposal !== item) return;
    proposal = null;
    if (!realtime.matches(item)) return;
    const {callId, streamId, token} = item;
    try {
      await connection.request({type:'realtimeDecision', id:1, callId, streamId, token, ...decision});
    } catch (err) {
      if (realtime.matches(item)) error = err.message;
    }
  }

  const realtime = realtimeTransport((...args) => connection.request(...args), () => activeCall);

  const streamAsr = createStreamAsr(async (command, timeout) => {
    const call = activeCall;
    if (!call || !await call.ready || activeCall !== call) throw new Error('Звонок прерван');
    return connection.request({...command, id:call.id, callId:call.callId}, timeout);
  });

  function startCall() {
    if (activeCall || !connected || !callSession) return;
    const callId = crypto.randomUUID(), id = callSession.id;
    const ready = connection.request({type:'callStart', id, callId}, 15000).then(() => true, () => {
      if (activeCall?.callId === callId) {
        error = 'Не удалось начать звонок. Проверьте соединение и повторите.';
        voiceMode = false;
      }
      return false;
    });
    voiceOpenedAt = performance.now();
    activeCall = {id, callId, ready, started:voiceOpenedAt, controller:new AbortController()};
  }
  function finishCall() {
    if (!activeCall) return;
    const {id, callId, started, controller} = activeCall;
    streamAsr.stop();
    proposal = null;
    chatAction = null;
    delegated = null;
    chatPending.length = 0;
    seenProposals.clear();
    realtime.stop();
    activeCall = null;
    controller.abort(connected ? 'closed' : 'offline');
    // On disconnect the server closes this UUID. Never replay callEnd on another socket.
    if (connected) connection.request({type:'callEnd', id, callId, durationMs:Math.round(performance.now() - started)}, 15000)
      .catch(err => { if (!err.disconnected) error = 'Не удалось подтвердить завершение звонка.'; });
  }
  $: if (!voiceMode && activeCall) finishCall();
  function setCallView(view) {
    callView = view;
    if (view !== 'ball') drawerOpen = false;
  }
  function callProfile() {
    setCallView('ball');
    if (profileOpen) return;
    if (overlay) openProfile();
    else drawerOpen = true;
  }
  function finishForExit() {
    voiceMode = false;
    finishCall();
    return !overlay || !(pendingInput || composer?.recordingMedia());
  }
  $: pendingInput = draftBusy || notesBusy || (profileOpen && instructionsDirty) ||
    images.length || preparing.length || voiceMessages.some(item => !item.speech);
  function overlayBack(event) {
    if (!finishForExit()) event.preventDefault();
  }
  function endVoiceMode() {
    if (!finishForExit()) return;
    if (overlay && callView === 'full' && overlayBridge?.openApp) return overlayBridge.openApp();
    if (overlay) overlayBridge?.close ? overlayBridge.close() : location.replace('/');
  }
  function openVoiceMode() {
    if (composer?.recordingMedia()) { error = "Завершите запись сообщения перед звонком."; return; }
    setCallView('full');
    if (voiceMode) return;
    speechError = '';
    const secretary = sessions.find(s => s.secretary);
    if (secretary && selected !== secretary.id) select(secretary.id);
    appsOpen = machineOpen = drawerOpen = settingsOpen = renameOpen = profileOpen = false;
    voiceMode = true;
  }
  if (openSecretaryOnLaunch || (useSessionUrl && initialSession === null)) {
    if (!cached?.sessions?.find(s => s.id === cached.selected)?.secretary) cached = null;
  } else if (initialSession !== null && initialSession !== String(cached?.selected)) {
    cached = null;
  }
  const handoff = takeUpdate(__SECRETARY_BUILD_ID__, new URL(location.href), () => sessionStorage);
  const resumed = cacheChat ? handoff : null;
  if (resumed) cached = resumed;
  let historyLoading = false, historyLoaded = false, historyHasMore = false, historyLoadingOlder = false, historyVersion = 0, historyToken = 0;
  // Тихий автоповтор без кнопки: при ошибке read повторяем с растущей паузой, спиннер сверху остаётся видимым.
  let historyRetryTimer = null, historyRetryAttempt = 0;
  let nodes = [], revoked = [], nodesReady = false, initialNodeId, profileMachines = false;
  let historyHost = cached?.replyHost;
  let sessions = cached?.sessions ?? [], history = cached?.history ?? [], queue = resumed?.queue ?? [], selected = cached?.selected ?? null, message = resumed?.draft ?? '', error = '', connected = false;
  let pendingApprovals = [], sessionUnavailable = false;
  if (cached) { historyLoaded = true; historyHasMore = cached.hasMore; }
  let voiceMessages = [], voiceStatus = '', videoInterval = '1', speaking = false, playing = false;
  const speech = createSpeechPlayer(value => { speaking = value; }, AudioContext, value => { playing = value; });
  function stopSpeech() { speech.stop(); if (connected) command({type:'speechStop'}); }
  function micPress() { speech.unlock(); stopSpeech(); }
  let smartTurn = true;
  async function recordStart() {
    if (callSession && connected) {
      smartTurn = true;
      const result = await command({type:'speechWarm'});
      smartTurn = result?.smartTurn !== false;
    }
  }
  async function loadVideoInterval() {
    try { const response = await fetch('/settings/video'); if (!response.ok) throw new Error(await response.text()); videoInterval = (await response.json()).interval; }
    catch (err) { voiceStatus = `Не удалось загрузить настройку: ${err.message}`; }
  }
  async function saveVideoInterval(event) {
    const value = event.target.value;
    try { const response = await fetch('/settings/video', {method:'PUT', body:value}); if (!response.ok) throw new Error(await response.text()); videoInterval = value; voiceStatus = ''; }
    catch (err) { voiceStatus = `Не удалось сохранить настройку: ${err.message}`; event.target.value = videoInterval; }
  }
  let assistantStatus = '';
  async function requestAssistant() {
    try { assistantStatus = (await host.requestAssistantRole()).held ? 'Готово: удерживайте Power' : 'Выберите Secretary помощником в настройках'; }
    catch { assistantStatus = 'Обновите приложение'; }
  }
  let machineOpen = false, drawerOpen = false, settingsOpen = false, renameOpen = false, newName = '', images = [], preparing = [];
  const attachmentDrafts = new Map();
  let composer, recordingActive = false, shared = [], shareBusy = false, switching = false;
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
      appsOpen = machineOpen = drawerOpen = settingsOpen = renameOpen = profileOpen = false;
      if (voiceMode) setCallView('ball');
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
  let agentPreview = '', supportsPreview = false;
  let messageReceipts = false, optimisticMessages = false, scrollRequest = 0;
  async function upload(url, options) {
    if (!connected) throw new Error('Нет подключения к Host');
    const headers = new Headers(options.headers);
    if (historyHost) headers.set('X-Secretary-Host', historyHost);
    return fetch(url, {...options, headers});
  }
  const delivery = createDelivery({ready:false, supportsOptimistic: () => optimisticMessages, supportsReceipts: () => messageReceipts, request: (value, timeout) => connection.request(value, timeout), fetch: upload, onChange: items => { preparing = items; }, revoke: url => URL.revokeObjectURL(url)});
  const interruptFeedback = createInterruptFeedback({onChange: (id, state) => { interruptStates = {...interruptStates, [id]:state}; }});
  let lastInteraction = performance.now();
  function updateBlocked() {
    if (!connected || connection.pending || !sessionsReceived || !current || sessionUnavailable || !historyLoaded ||
        historyLoading || historyLoadingOlder || historyRetryTimer || !messageList || replyTarget) return true;
    // Shared hosted origins must reload from the authenticated Host, never from another account’s snapshot.
    if (!cacheChat && (messageList.readingPosition() || returnToChat || message.trim())) return true;
    if (voiceMode || speaking || playing || voiceMessages.length || composer?.busyForUpdate() ||
        drafts.busy || attachmentDrafts.size || images.length || preparing.length || shareBusy || shared.length ||
        Object.values(interruptStates).some(state => state?.pending)) return true;
    if (overlay || notesBusy || notesOpen || machineOpen || renameOpen || settingsOpen || profileOpen || sheetOpen ||
        appsOpen || downloadsOpen || drawerOpen || limitsOpen || resetting || pendingApprovals.length) return true;
    return document.hidden || !navigator.onLine || performance.now() - lastInteraction < 1200 ||
      document.activeElement?.matches('input, textarea, [contenteditable=true]') ||
      window.getSelection()?.type === 'Range' ||
      document.querySelector('iframe, dialog[open], [aria-modal="true"], input[type=password], button:active') ||
      [...document.querySelectorAll('audio,video')].some(media => !media.paused);
  }
  function updateSnapshot() {
    if (!cacheChat) return null;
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
  let reconnecting = false, attemptTimer;
  let hostChanged = false;
  function showHostChange(dialog) { dialog.showModal(); }
  const connection = createConnection({
    canRequest: () => connected || (cacheChat && historyHost === undefined),
    url: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`,
    onAttempt: () => { attemptTimer = setTimeout(() => { reconnecting = true; }, 250); },
    onClose: () => {
      clearTimeout(attemptTimer);
      reconnecting = false;
      replies.disconnect(); sessionsReceived = false;
      delivery.setReady(false);
      connected = nodesReady = false; finishCall(); messageReceipts = false; supportsPreview = false; agentPreview = ''; for (const id of voiceTimings.keys()) finishVoiceTiming(id); speech.stop(); interruptFeedback.disconnect(); },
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
  // Между страницами звонок может завершиться или получить первую реплику.
  let callsDuringRead;
  async function loadHistory(id, older = false, sync = false) {
    const token = ++historyToken;
    callsDuringRead = new Map();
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
        let messages = first.messages;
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
        const refreshCalls = history.filter(m => m.kind === 'call' && (!m.hasTurns || m.durationMs == null)).map(m => m.callId);
        const page = await connection.request({type:'read', id, refreshCalls:refreshCalls.length ? refreshCalls : undefined}, 15000);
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
        const merged = mergeHistory(history, pages.reverse().flat(), lastCursor, page.refreshedCalls);
        history = merged.messages; setQueue(batch.queue);
        if (!merged.overlap) { historyHasMore = batch.hasMore; historyVersion++; }
        historyLoaded = true;
        historyRetryAttempt = 0;
      }
      if (callsDuringRead.size) history = history.map(m => {
        const change = m.kind === 'call' && callsDuringRead.get(m.callId);
        return change ? {...m, ...change, hasTurns:m.hasTurns || change.hasTurns} : m;
      });
    } catch (err) {
      if (token !== historyToken || selected !== id) return;
      // Офлайн/разрыв: молча ждём переподключения (после hello обновим историю), лишних повторов нет.
      if (err.disconnected) return;
      scheduleHistoryRetry(id, older, sync);
    }
    finally {
      if (token === historyToken) callsDuringRead = undefined;
      // Во время паузы автоповтора спиннер остаётся: догрузка выглядит как обычная фоновая подгрузка.
      if (token === historyToken && !historyRetryTimer) {
        if (older) historyLoadingOlder = false;
        else historyLoading = false;
      }
    }
  }
  let draftBusy = false;
  const drafts = createDrafts({onBusy: busy => draftBusy = busy, request: value => connection.request(value), selected: () => selected, setText: text => { message = text; }, onError: value => { error = value; }});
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
      history = []; setQueue([]); agentPreview = ''; message = '';
      machineOpen = false;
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
    downloadsOpen = appsOpen = machineOpen = drawerOpen = settingsOpen = renameOpen = profileOpen = notesOpen = limitsOpen = false;
    if (voiceMode) setCallView('ball');
    const secretary = sessions.find(s => s.secretary);
    openSecretaryPending = !secretary;
    if (secretary) select(secretary.id);
  }
  const camera = createCamera({request: value => connection.request(value), connected: () => connected});
  function handleMessage(msg) {
    if (msg.type === 'realtime') {
      if (msg.kind === 'proposal') {
        if (realtime.matches(msg) && !seenProposals.has(msg.token)) {
          seenProposals.add(msg.token);
          proposal = msg;
        }
        return;
      }
      if (msg.kind === 'dismiss') {
        if (proposal?.token === msg.token && realtime.matches(msg)) proposal = null;
        return;
      }
      if (msg.kind === 'error' && realtime.matches(msg)) proposal = null;
      return realtime.event(msg);
    }
    if (msg.type === 'approvals') pendingApprovals = msg.approvals || [];
    if (msg.type === 'experimentalMode') { experimentalMode = msg.enabled === true; return; }
    if (msg.type === 'secretary_reply' || msg.type === 'replySeen') replies.receive(msg);
    if (msg.type === 'hello') {
      if (connected) return;
      clearTimeout(attemptTimer);
      reconnecting = false;
      // A shared gateway may reconnect this document to another database with matching thread IDs.
      if (historyHost !== undefined && historyHost !== msg.replyHost &&
          (!cacheChat || pendingInput || drafts.busy || attachmentDrafts.size || voiceMessages.length ||
           voiceMode || composer?.busyForUpdate() || shareBusy || shared.length || notesOpen || profileOpen)) {
        hostChanged = true;
        connection.disconnect();
        return;
      }
      hostChanged = false;
      experimentalMode = msg.experimentalMode === true;
      if (historyHost !== msg.replyHost) {
        // Cursors are local to a database. Never merge cached rows into another Host.
        if (historyHost !== undefined) replyTarget = null;
        returnToChat = null;
        resumeCursor = undefined;
        // A saved draft still belongs to the previous Host. Clear before enabling
        // sends, even if the new Host never answers the draft request.
        if (historyHost !== undefined || (resumed && historyHost === resumed.replyHost)) {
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
      connected = true;
      optimisticMessages = msg.optimisticMessages === 1;
      messageReceipts = msg.messageReceipts === 1;
      supportsPreview = msg.agentPreview === 1;
      delivery.setReady(true);
      if (voiceMode) startCall();
      for (const item of voiceMessages) if (item.checkCall) checkCallReceipt(item);
      apps.refresh(); notesRevision++; drafts.reconnect(); camera.reconnect(); if (selected !== null) loadHistory(selected, false, historyLoaded); updates.check();
      return;
    }
    if (msg.type === 'agent_preview') {
      if (supportsPreview && msg.sessionId === selected) agentPreview = msg.text ?? '';
      return;
    }
    if (camera.receive(msg)) return;
    drafts.receive(msg, document.activeElement?.id === 'message');
    if (msg.type === 'apps_changed' || (msg.type === 'message' && msg.message.preview?.id)) apps.refresh();
    if (shouldReloadNotes(msg, selected, current?.secretary)) notesRevision++;
    if (msg.type.startsWith('speech_') && msg.voiceTimingId && !voiceMode && !overlay) {
      finishVoiceTiming(msg.voiceTimingId);
      if (msg.type === 'speech_start') stopSpeech();
      return;
    }
    if (msg.type === 'speech_start') { speechError = ''; speech.start(); }
    if (msg.type === 'speech_event' && voiceTimings.has(msg.voiceTimingId)) voiceTimings.get(msg.voiceTimingId).event ??= performance.now();
    if (msg.type === 'speech_audio' && speech.audio(msg.data, msg.rate)) {
      const timing = voiceTimings.get(msg.voiceTimingId);
      if (timing) { timing.audio = performance.now(); finishVoiceTiming(msg.voiceTimingId); }
    }
    if (['speech_done', 'speech_cancel', 'speech_error'].includes(msg.type)) finishVoiceTiming(msg.voiceTimingId);
    if (msg.type === 'speech_done') speech.done();
    if (msg.type === 'speech_cancel') speech.stop();
    if (msg.type === 'speech_error') {
      speech.stop();
      speechError = msg.code === 'rate_limit_exceeded'
        ? 'Достигнут лимит озвучки. Ответ можно прочитать в чате.'
        : 'Озвучка недоступна. Ответ можно прочитать в чате.';
      if (!voiceMode && !overlay) error = speechError;
    }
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
    if (msg.type === 'callChanged' && msg.sessionId === selected) {
      callsDuringRead?.set(msg.callId, {...callsDuringRead.get(msg.callId), hasTurns:true});
      history = history.map(m => m.kind === 'call' && m.callId === msg.callId ? {...m, hasTurns:true, revision:(m.revision ?? 0) + 1} : m);
    }
    if (msg.type === 'message' && msg.sessionId === selected) {
      const m = msg.message;
      if (m.kind === 'call' && m.durationMs != null && callsDuringRead) {
        callsDuringRead.set(m.callId, {durationMs:m.durationMs, hasTurns:m.hasTurns || callsDuringRead.get(m.callId)?.hasTurns || false});
      }
      history = receiveMessage(history, m);
    }
    if (msg.type === 'queue' && msg.sessionId === selected) setQueue(msg.items);
    if (msg.type === 'interrupt_result') interruptFeedback.result(msg.sessionId, msg.requestId, msg.outcome);
    if (msg.type === 'error') error = msg.message;
  }
  async function submit(immediate = false, video = null) {
    if (!current || readOnly || (video && sessions.find(s => s.id === video.id)?.node_id != null)) return;
    const attachments = remote ? [] : images;
    if (!video && !message.trim() && !attachments.length) return;
    if (!video && message.trim() === '/compact') {
      if (!connected) { error = 'Для /compact нужно подключение к серверу'; return; }
      if (attachments.length) { error = 'Команду /compact нельзя отправить с вложениями'; return; }
      if (current?.status === 'running') { error = 'Сессия работает'; return; }
      const id = selected;
      try { await connection.request({type:'compact', id}); if (selected === id && message.trim() === '/compact') { message = ''; scheduleDraft(''); } } catch (err) { error = err.message; }
      return;
    }
    const sent = video ? {id:crypto.randomUUID(), sessionId:video.id, text:'', images:[video], immediate} : {id:crypto.randomUUID(), sessionId:selected, text:message, images:attachments, immediate};
    if (!video) { message = ''; if (!remote) images = []; scheduleDraft(''); drafts.save(selected); }
    if (!interruptStates[sent.sessionId]?.pending) interruptFeedback.clear(sent.sessionId);
    scrollRequest++;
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
  function discardVoice(item) {
    delivery.forget(item.key);
    voiceMessages = voiceMessages.filter(v => v.key !== item.key);
    for (const image of item.images ?? []) if (image.url) URL.revokeObjectURL(image.url);
  }
  async function checkCallReceipt(item) {
    try {
      const result = await connection.request({type:'callReceipt', id:item.id, callId:item.checkCall, clientMessageId:item.key}, 15000);
      if (result.received) discardVoice(item);
      else if (result.received === false) voiceMessages = voiceMessages.map(v => v.key === item.key
        ? {...v, checkCall:null, error:'Фраза не доставлена. Можно отправить её отдельно в чат.'} : v);
    } catch {
      // The next reconnect or manual check can confirm the receipt without resending the turn.
    }
  }

  let chatAction = null, delegated = null;
  const chatPending = [];
  function cancelChatAction() {
    chatAction = chatPending.shift() ?? null;
  }

  async function sendChatAction(target, text, delegate) {
    const action = chatAction;
    if (!action || action.sending || (!delegate && !target) || !text) return;
    chatAction.sending = true;
    const key = crypto.randomUUID();
    const cancelled = () => action !== chatAction || activeCall !== action.call || !voiceMode || !connected ||
      !chatTargets(sessions).some(s => s.id === target.id && s.node_id === target.node_id && s.folder === target.folder);
    try {
      if (delegate) {
        const {id,callId} = action.call;
        const result = await connection.request({type:'callDelegate',id,callId,key:action.key,text},30000);
        if (activeCall === action.call) delegated = result.task;
        if (chatAction === action) cancelChatAction();
        return;
      }
      const sent = await delivery.submit(target.id, key, () => ({text, immediate:false}), undefined, {live:true, cancelled});
      if (action !== chatAction) return;
      if (sent) cancelChatAction();
      else chatAction.error = 'Чат недоступен. Сообщение не отправлено.';
    } catch (err) {
      delivery.forget(key);
      if (action === chatAction) chatAction.error = deliveryError(err);
    }
  }

  async function sendVoice(item) {
    if (item.checkCall) return checkCallReceipt(item);
    const call = item.speech ? activeCall : null;
    if (item.speech && !call) return;
    const update = changes => {
      voiceMessages = voiceMessages.map(v => v.key === item.key ? {...v, ...changes} : v);
    };
    if (item.kind === 'voice') update({error:''});
    else {
      if (!call && item.id === selected) {
        scrollRequest++;
        if (item.images?.length && item.text) { scheduleDraft(''); drafts.save(item.id); }
      }
      voiceMessages = [...voiceMessages, {...item, kind:'voice', error:'', afterCursor:item.id === selected ? (history.at(-1)?.cursor ?? 0) : 0}];
    }
    let transcript = item.transcript;
    const pendingDraft = call ? (chatPending.at(-1) ?? chatAction) : null;
    try {
      const delivered = await delivery.submit(item.id, item.key, async () => {
        const signal = AbortSignal.any([AbortSignal.timeout(180000), item.signal, call?.controller.signal].filter(Boolean));
        if (call && !await call.ready) throw new Error('Звонок не начался');

        if (!transcript) {
          const wav = await item.wav;
          if (!wav) throw new Error('Не услышал речь');
          const response = await upload('/voice', {method:'POST', headers:{'Content-Type':'audio/wav'}, body:wav, signal});
          if (!response.ok) throw new Error('Не удалось распознать речь. Повторите отправку.');
          transcript = (await response.json()).text;
          if (!transcript) throw new Error('Речь не распознана');
          update({transcript});
        }
        if (item.timing) item.timing.recognized = performance.now();
        const text = voiceText([item.text, transcript].filter(Boolean).join('\n\n'), item.seconds);
        if (item.images?.length) {
          const sent = {images:item.images, text, immediate:false};
          try {
            return await delivery.prepareAttachments(sent, () => {
              update({images:sent.images, uploadedCount:sent.images.filter(image => image.uploaded).length});
            });
          } catch (error) {
            update({images:sent.images});
            throw error;
          }
        }
        return {text, callId:call?.callId, voice:!!call, immediate:item.immediate === true, voiceTimingId:item.timing ? item.key : undefined};
      }, () => {
        item.signal?.throwIfAborted();
        call?.controller.signal.throwIfAborted();
        // ASR may finish out of order. Resolve dictation in delivery order, before sending anything.
        const draft = call ? chatText(transcript) : undefined;
        const open = chatPending.at(-1) ?? pendingDraft ?? chatAction;
        if (call && (draft !== undefined || open?.call === call)) {
          discardVoice(item);
          if (!voiceMode || activeCall !== call) return false;
          if (draft !== undefined) {
            const action = {text:draft, call, key:item.key};
            if (chatAction) chatPending.push(action);
            else chatAction = action;
          } else if (!open.sending && (open === chatAction || chatPending.includes(open))) {
            open.text = [open.text, transcript].filter(Boolean).join(' ');
            if (open === chatAction) chatAction = open;
          }
          return false;
        }
        if (item.timing) voiceTimings.set(item.key, item.timing);
        update({dispatching:true});
        return true;
      }, {live:!!call, cancelled:() => !voiceMessages.some(v => v.key === item.key)});
      if (!delivered) return;
      if (call || !optimisticMessages || item.id !== selected || confirmed.has(item.key)) discardVoice(item);
      else update({acknowledged:true});
    } catch (err) {
      if (item.timing) { if (!voiceTimings.has(item.key)) voiceTimings.set(item.key, item.timing); finishVoiceTiming(item.key); }
      if (call && (call.controller.signal.reason === 'offline' || err.disconnected || err.uncertain)) {
        // Preserve the recording in memory. An explicit retry becomes a normal voice note
        // with the same UUID, never a continuation on a different call.
        delivery.forget(item.key);
        const checkCall = err.disconnected || err.uncertain ? call.callId : null;
        update({speech:false, immediate:false, timing:undefined, signal:undefined, checkCall,
          error:checkCall ? 'Доставка фразы не подтверждена. Проверьте её в чате.' : 'Связь прервалась. Можно отправить фразу отдельно в чат.'});
        if (connected && checkCall) checkCallReceipt({...item, checkCall});
        return;
      }
      if (call && (call.controller.signal.aborted || item.signal?.aborted)) {
        discardVoice(item);
        return;
      }
      let reason = deliveryError(err);
      if (item.speech) {
        if (item.timing?.recognized) reason = 'Не удалось отправить фразу. Проверьте чат.';
        else reason = 'Не удалось распознать речь. Повторите или напишите в чат.';
      }
      update({error:reason});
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
  function openProfile(machines = false) { profileMachines = machines; drawerOpen = false; profileOpen = true; }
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
  // Keep empty calls in history: callChanged may reveal the first turn after hangup.
  $: visibleHistory = history.filter(item => {
    if (item.kind === 'call' && item.hasTurns === false && (item.durationMs != null || item.interrupted)) return false;
    return !resumeThrough || item.cursor <= (current.runningSince ?? 0) || item.cursor > resumeThrough ||
      !['step', 'stepResult', 'stepEnd', 'writing', 'thinking'].includes(item.kind);
  });
  $: progressText = showProgress && runningHere && (!resumeThrough || history.at(-1)?.cursor > resumeThrough) ? activityStatus(history, current?.runningSince) : '';
  // Queued messages are not accepted by the agent yet, so they come after history.
  // Общий индикатор хода прячем, пока есть неотправленное: иначе «В очереди» + «Пишет ответ…» спорят.
  $: showActivity = connected && !agentPreview && !interruptStates[selected]?.pending;
  $: groupedHistory = groupSteps(insertVoices(mergeSwitches(mergeApprovals(uniqueMessages(visibleHistory), pendingApprovals)).map(m => ({...m, images:[...(m.images || []), ...(m.files || [])], key:m.clientMessageId || `${selected}:${m.cursor}`})), voiceMessages.filter(item => item.id === selected && !item.speech), confirmed), showProgress, runningHere && showActivity, current?.runningSince);
  $: preparingHere = preparing.filter(item => item.sessionId === selected);
  $: accepted = new Set(history.map(item => item.clientMessageId).filter(Boolean));
  $: confirmed = new Set([...accepted, ...queue.map(item => item.clientMessageId)]);
  $: for (const item of voiceMessages) {
    if ((item.acknowledged && item.id !== selected) || ((item.acknowledged || item.error) && item.id === selected && confirmed.has(item.key))) discardVoice(item);
  }
  $: for (const item of preparing) {
    if (item.acknowledged && item.sessionId !== selected) delivery.discard(item.id);
    else if ((item.acknowledged || item.error) && item.sessionId === selected && confirmed.has(item.id)) delivery.discard(item.id);
  }
  $: failedIds = new Set(history.flatMap(item => item.kind === 'error' ? item.clientMessageIds ?? [] : []));
  $: pending = splitQueue(queue.filter(item => !item.callId && !accepted.has(item.clientMessageId)), current?.status, failedIds);
  $: pendingRows = deliveryRows(confirmed, [], preparingHere).map(item => ({
    ...item, canRetry:!item.uncertain || (messageReceipts && item.protectedSend),
  }));
  $: pendingHere = pending.waiting.length + preparingHere.length;
  $: messages = [

    ...(experimentalMode && current?.secretary ? groupedHistory.filter(m => m.kind !== 'steps') : groupedHistory),
    ...pending.reports,
    ...(agentPreview ? [{kind:'agent_preview', text:agentPreview, key:`${selected}:preview`}] : []),
    ...pendingRows,
    ...(showActivity && progressText && shouldShowActivity({sessionStatus:current?.status, live:!!groupedHistory.at(-1)?.live, pendingCount:pendingHere}) ? [{kind:'activity', text:progressText, key:`${selected}:activity`}] : []),
  ];
  $: if (cacheChat && historyLoaded && selected !== null) {
    try { localStorage.setItem('last-chat', JSON.stringify({replyHost:historyHost, selected, sessions, history:cacheHistory(history.slice(-30)).map(m => ({...m, images:m.images?.filter(image => !image.video || image.video.time === 0)})), hasMore:historyHasMore || history.length > 30})); } catch { localStorage.removeItem('last-chat'); }
  }
  $: current = sessions.find(s => s.id === selected);
  $: machineVisible = current && !current.secretary && !!current.folder;
  $: remote = current?.node_id != null;
  $: node = nodes.find(n => n.id === current?.node_id);
  $: machine = remote ? machineLabel(current.node_id, nodes, connected && nodesReady, revoked) : '';
  $: readOnly = remote && (!nodesReady || !node);
  $: lostAccess = remote && revoked.some(n => n.id === current.node_id);
  $: ready = connected && nodesReady && node?.online && node.harnesses.includes(current.harness);
  async function changeCallModel(model) {
    const secretary = sessions.find(s => s.secretary);
    if (!connected || !secretary || voiceMode || secretary.status === 'running') throw new Error();
    const {id, harness, reasoning} = secretary;
    const supported = model.supportedReasoningEfforts?.some(level => level.reasoningEffort === reasoning);
    await connection.request({type:'settings', id, harness, model:model.id, reasoning:supported ? reasoning : null}, 15000);
    // configure публикует sessions до reply.
    if (!sessions.some(s => s.id === id && s.harness === harness && s.model === model.id)) throw new Error();
  }
  $: callSession = sessions.find(s => s.secretary);
  $: voiceProps = {
    delegated:sessions.find(s => s.id === delegated),
    realtime, streamAsr, voiceMessages, smartTurn, speechError, sessionId:callSession?.id,
    running:callSession?.status === 'running', processing:voiceMessages.some(item => item.id === callSession?.id && item.speech && !item.error),
    speaking:playing, connected:connected && !!callSession, openedAt:voiceOpenedAt,
    onstart:model => { startCall(); micPress(); if (!model) recordStart(); }, onvoice:item => sendVoice({...item, speech:true}),
    onphoto:image => connection.request({type:'send', id:callSession.id, text:'Снимок с камеры', images:[image]}), oncamera:camera.set,
    onstopspeech:stopSpeech, onpausespeech:speech.pause,
  };
  $: readingSecretary = current?.secretary && !editorOpen && (!voiceMode || callView === 'ball') &&
    !sheetOpen && !drawerOpen && !settingsOpen && !renameOpen && !limitsOpen && !notesOpen;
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
    window.addEventListener('pagehide', finishCall);
    if (overlay) window.addEventListener('secretary-overlay-back', overlayBack);
    let shareListener;
    if (Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('Share')) {
      share.addListener('received', loadShared).then(listener => { shareListener = listener; loadShared(); });
    }
    const reconnect = () => { if (document.visibilityState === 'visible') { connection.connect(); updates.check(); } };
    const updateTimer = setInterval(() => { if (document.visibilityState === 'visible') updates.check(); }, 5000);
    if (useSessionUrl) window.addEventListener('popstate', restoreSessionFromUrl);
    const protectPending = event => {
      if (voiceMessages.some(item => !item.speech && !item.acknowledged) || preparing.some(item => !item.acknowledged && !confirmed.has(item.id))) {
        event.preventDefault();
        event.returnValue = true;
      }
    };
    window.addEventListener('beforeunload', protectPending);
    window.addEventListener('online', reconnect);
    document.addEventListener('visibilitychange', reconnect);
    const vv = window.visualViewport;
    // Blur can fire while Svelte removes the send button. Measure after the DOM update.
    const update = () => queueMicrotask(() => {
      if (chatViewport) keyboard = keyboardInset({ viewport: vv, container: chatViewport, activeElement: document.activeElement });
    });
    if (vv) { vv.addEventListener('resize', update); vv.addEventListener('scroll', update); }
    window.addEventListener('resize', update);
    document.addEventListener('focusin', update);
    document.addEventListener('focusout', update);
    update();
    return () => { window.removeEventListener('secretary-overlay-back', overlayBack); window.removeEventListener('pagehide', finishCall); finishCall(); shareListener?.remove(); clearInterval(updateTimer); replies.destroy(); for (const name of events) document.removeEventListener(name, interaction, true); clearHistoryRetry(); updates.stop(); interruptFeedback.dispose(); clearTimeout(attemptTimer); connection.stop(); window.removeEventListener('popstate', restoreSessionFromUrl); window.removeEventListener('beforeunload', protectPending); window.removeEventListener('online', reconnect); document.removeEventListener('visibilitychange', reconnect); window.removeEventListener('resize', update); document.removeEventListener('focusin', update); document.removeEventListener('focusout', update); vv?.removeEventListener('resize', update); vv?.removeEventListener('scroll', update); };
  });
</script>

<svelte:head><title>Secretary</title></svelte:head>

{#if voiceMode}
  {#if chatAction}
    {#key chatAction.key}
      <VoiceChatAction action={chatAction} {sessions} onsend={sendChatAction} oncancel={cancelChatAction} />
    {/key}
  {:else if proposal}
    {#key proposal.token}
      <LiveProposal {proposal} ondecide={decideProposal} />
    {/key}
  {/if}
  <VoiceMode {...voiceProps} view={callView} onview={setCallView} onprofile={callProfile} onclose={endVoiceMode} />
  {#if loadDevice && !overlay}
    {#await loadDevice() then device}
      <svelte:component this={device.default} showChat={drawerOpen || profileOpen} view={callView} onview={setCallView} />
    {/await}
  {/if}
{/if}
<div class={overlay && voiceMode && callView !== 'ball' ? 'hidden' : 'contents'} inert={voiceMode && callView !== 'ball'}>
{#if appsOpen}
  <AppsScreen onback={() => (appsOpen = false)} />
{:else if downloadsOpen}
  <DownloadsScreen onback={() => (downloadsOpen = false)} />
{:else if profileOpen}
  <ProfileScreen {nodes} initialMachines={profileMachines} onthread={newThread}
    {realtime} {connected}
    onchangeModel={changeCallModel} callActive={voiceMode}
    {showProgress} onchangeprogress={changeProgress}
    request={value => connection.request(value)}
    {videoInterval}
    {voiceStatus}
    {assistantStatus}
    {sessions}
    {ownerName}
    {experimentalMode}
    onexperimentalchange={enabled => command({type:'setExperimentalMode', enabled})}
    secretary={sessions.find(s => s.secretary)}
    bind:dirty={instructionsDirty}
    onback={() => { profileOpen = false; drawerOpen = profileMachines; if (overlay) { if (voiceMode) setCallView("full"); else endVoiceMode(); } }}
    onownerchange={name => (ownerName = name)}
    onsaveVideoInterval={saveVideoInterval}
    onrequestAssistant={requestAssistant}
    onresetHost={() => { if (confirm('Сбросить адрес Host и забыть вход?')) host.reset(); }}
  />
{:else}
  <div class="flex h-dvh flex-col bg-neutral-950 text-neutral-200" style:padding-bottom="var(--voice-preview-bottom, 0px)">
    {#if overlay && !voiceMode}
      <button class="btn" onclick={endVoiceMode}>Закрыть окно</button>
      {#if recordingActive}<p role="status" class="px-3 py-1 text-center text-sm text-amber-200">Завершите запись сообщения перед закрытием.</p>
      {:else if pendingInput}<p role="status" class="px-3 py-1 text-center text-sm text-amber-200">Звонок завершён. Сохраните изменения перед закрытием.</p>{/if}
    {/if}
    <WorkingSheet bind:this={workingSheet} onvisibility={value => sheetOpen = value} {working} {sessions} onselect={openWorkingThread} />
    <TopBar secretary={current?.secretary} working={working.length} onworking={() => workingSheet.open()}
      {title}
      {machine}
      onmachine={machineVisible ? () => machineOpen = true : undefined}
      {ready}
      status={current?.status}
      {connected} {reconnecting}
      onmenu={() => (drawerOpen = true)}
      oncall={sessions.some(s => s.secretary) ? openVoiceMode : null} calling={voiceMode}
      {notesCount}
      onnotes={() => (notesOpen = !notesOpen)}
      onsettings={openSettings}
    />

    {#if machineVisible}
      <Modal open={machineOpen} title="Машина и папка" onclose={() => machineOpen = false}>
        <p class="break-words text-sm font-medium">{machine || 'Host · ' + (connected ? 'В сети' : 'Нет связи')}{remote && !connected ? ' · Нет связи с Host' : ''}</p>
        <code class="my-3 block select-text whitespace-pre-wrap break-all rounded-lg bg-neutral-950 p-3 text-sm">{current.folder}</code>
        {#if lostAccess}
          <p class="mt-1 text-amber-300">Этот тред доступен только для чтения. Задания из очереди не будут запущены.</p>
        {:else if remote && connected && nodesReady && !node}
          <p class="mt-1 text-amber-300">Машина недоступна. Отправка отключена.</p>
        {:else if remote && connected && nodesReady && !node.online}
          <p class="mt-1 text-amber-300">Задания запустятся автоматически, когда {node.name} подключится. До запуска их можно отменить.</p>
        {:else if remote && connected && nodesReady && !ready}
          <p class="mt-1 text-amber-300">{current.harness} недоступен. Задания в очереди запустятся автоматически, когда агент станет доступен.</p>
        {/if}
      </Modal>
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
      {#if voiceMode && current?.secretary}
        <p>Изменить настройки чата можно после завершения звонка.</p>
      {:else if current}{#key selected}<SettingsPanel {initialNodeId} {nodes} session={current} {connected} onsave={saveSettings} onstop={stop} oncreate={createThread} onrename={openRename} />{/key}{/if}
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
          loadTranscript={callId => connection.request({type:'callTranscript', id:selected, callId}, 15000)} {scrollRequest} ondecide={decideApproval} {messages} {sessions} {historyLoaded} {historyLoading} {connected} historyHasMore={historyHasMore} {historyLoadingOlder} onloadOlder={() => loadHistory(selected, true)} bottomInset={composerHeight + keyboard} onselect={select} onrestorePreparing={restorePreparing} onretryPreparing={delivery.retry} ondiscardPreparing={delivery.discard} restoreDisabled={!!message.trim() || !!images.length} onretryVoice={sendVoice} oncancelVoice={discardVoice} />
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
              <QueuePanel items={pending.waiting} canCancel={remote && !readOnly} offline={remote && !ready} oncancelQueued={id => command({type:'cancelQueued', id:selected, messageId:id})} {connected} {keyboard} onsendQueued={sendQueued} />
            {/key}
          {/if}
          <Composer oneditor={open => editorOpen = open} bind:recordingActive {remote} calling={voiceMode} loadReferences={(id, query) => connection.request({type:'references', id, query}).then(result => result.references)} sessionHarness={current?.harness} sessionFolder={current?.folder} loadCommands={id => connection.request({type:'slashCommands', id}).then(result => result.commands)} bind:this={composer} {videoInterval} bind:value={message} bind:images={() => remote ? [] : images, value => images = value} disabled={selected === null || readOnly} stopDisabled={!connected || !!interruptStates[selected]?.pending} running={current?.status === 'running'} sessionId={selected} oninput={scheduleDraft} onsubmit={submit} oninterrupt={interrupt} onvoice={sendVoice} onvideo={video => submit(false, video)} />
          {/if}
        </div>
      </div>
    </div>


    <SessionDrawer {sessionHref} {nodes} open={drawerOpen} {sessions} {selected} {connected} {ownerName} onhide={s => setHidden(s, true)} onrestore={s => setHidden(s, false)} onselect={select} onclose={() => (drawerOpen = false)} onprofile={() => openProfile()} onmachines={() => openProfile(true)} {revoked} onlimits={openLimits} onapps={() => { drawerOpen = false; appsOpen = true; }} ondownloads={() => { drawerOpen = false; downloadsOpen = true; }} />
  </div>
{/if}
</div>

{#if hostChanged}
  <dialog use:showHostChange oncancel={event => event.preventDefault()}
    aria-labelledby="host-change" class="m-auto max-w-xs rounded-xl bg-neutral-900 p-5 text-white backdrop:bg-black">
    <h2 id="host-change" class="font-semibold">Подключён другой Host</h2>
    <p class="my-3 text-sm">Отправка остановлена. Вернитесь в прежний аккаунт и проверьте подключение. При перезагрузке несохранённые данные исчезнут.</p>
    <button class="py-3" onclick={connection.connect}>Проверить подключение</button>
    <button class="py-3 text-neutral-300" onclick={() => location.reload()}>Перезагрузить без сохранения</button>
  </dialog>
{/if}
