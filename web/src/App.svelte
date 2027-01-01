<script>
  import { legacyNodePhotos, nodeImageError } from '../../server/attachment-limits.js';
  import FailureStatus from './components/FailureStatus.svelte';
  import { withAcceptance, retainCleanSend, failureDismissals, createCleanTimeline, cleanFailures, cleanMessages, isCleanMessage, cancellableRetries } from './clean-feed.js';
  import ArtifactDialog from './components/ArtifactDialog.svelte';
  import {submitAnswer} from './visual.js';
  import {offerMenu, phoneLaunch, phoneRoute} from './phone-request.js';
  import {phoneCommand, trustedRequest} from '../../server/android-command.js';
  import { androidActions } from './android-actions.js';
  import { onMount, tick, setContext } from 'svelte';
  import { storageKey } from './host-storage.js';
  import { replyReceipts } from './receipts.js';
  import { createReplyNotifications } from './browser-notifications.js';
  import { realtimeTransport } from './realtime-transport.js';
  import { createConnection } from './connection.js';
  import { transientError } from './transient-error.js';
  import { createDelivery, deliveryError } from './delivery.js';
  import { createDrafts } from './drafts.js';
  import { createCamera } from './camera.js';
  import { createSendOrder, insertVoices, mergeApprovals, receiveMessage, deliveryRows, uniqueMessages } from './history.js';
  import { createHistoryLoader } from './history-loader.js';
  import { shouldReloadNotes } from './notes.js';
  import { createInterruptFeedback } from './interrupt-feedback.js';
  import { createUpdateChecker, prepareUpdate, takeUpdate, switchDocument } from './updates.js';
  import QueuePanel from './components/QueuePanel.svelte';
  import { splitQueue, shouldShowActivity, shouldShowSendNow } from './pending-message.js';
  import { keyboardInset } from './viewport.js';
  import { isVMDisabling, machineLabel } from './nodes.js';
  import WorkingSheet from './components/WorkingSheet.svelte';
  import { workingAgents } from './top-bar-status.js';
  import TopBar from './components/TopBar.svelte';
  import { cacheHistory, activityStatus, groupSteps, progressEnabled, saveProgress } from './activity-status.js';
  import UserTodo from './components/UserTodo.svelte';
  import Notes from './components/Notes.svelte';
  import SessionDrawer from './components/SessionDrawer.svelte';
  import SettingsPanel from './components/SettingsPanel.svelte';
  import { createGeo } from './geo.svelte.js';
  import GeoCards from './components/GeoCards.svelte';
  import { photoRetried, retryCancelledPhoto } from './retry-photo.js';
  import MemoryDraft from './components/MemoryDraft.svelte';
  import OwnerCard from './components/OwnerCard.svelte';
  import MessageList from './components/MessageList.svelte';
  import { voiceText } from './voice.js';
  import { createVoiceDelivery } from './voice-delivery.js';
  import { createSpeechPlayer } from './speech.js';
  import Composer from './components/Composer.svelte';
  import VoiceChatAction, { chatText, chatTargets } from './components/VoiceChatAction.svelte';
  import LiveProposal from './components/LiveProposal.svelte';
  import {reviewProposal} from './live-tools.js';
  import { powerCall, powerMicrophoneAllowed } from './power-call.js';
  import VoiceMode from './components/VoiceMode.svelte';
  import Modal from './components/Modal.svelte';
  import { applySwitchReply, decisionLocks } from './model-switch.js';
  import { applySessionDelta, previewSessions, sessionEdits } from './session-edits.js';
  import AppsScreen from './components/AppsScreen.svelte';
  import { createApps } from './apps.js';
  import { createDownloads } from './downloads.js';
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
  // Legacy overlay documents are independent of the Android assistant launch.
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
  let voiceMode = overlay, callView = overlay && !overlayBridge?.openApp ? 'panel' : 'full', speechError = '', voiceOpenedAt = performance.now();
  const voiceTimings = new Map();
  function finishVoiceTiming(id) {
    const timing = voiceTimings.get(id);
    if (!timing) return;
    voiceTimings.delete(id);
    const values = Object.fromEntries(['listening', 'end', 'recognized', 'event', 'audio'].map(key => [key, timing[key] == null ? null : Math.round(timing[key] - timing.press)]));
    console.info('Voice Call ms', values);
    if (connected) command({type:'voiceTiming', values});
  }
  let memoryCard = null, chatCard = null, memoryDraft = null;

  let chatOwnerCard;

  function rememberCard(card) {
    try {
      if (card?.type === 'ownerMemory' && card.token) sessionStorage.setItem('memory-card:'+historyHost,card.token);
      else sessionStorage.removeItem('memory-card:'+historyHost);
    } catch {}
  }
  async function restoreCard() {
    const epoch=connectionEpoch;
    let token;
    try { token=sessionStorage.getItem('memory-card:'+historyHost); } catch { return; }
    if (!token) return;
    try {
      const {card}=await connection.request({type:'memoryRestore',token},10000);
      if (epoch!==connectionEpoch || chatCard || hostChanged) return;
      if (card?.token===token) chatCard=card;
      else rememberCard(null);
    } catch { /* Keep the token for reconnection. */ }
  }
  function proposeMemory(text) {
    if (!canProposeMemory) return;
    chatCard = null;
    memoryDraft = {text};
  }

  function previewMemory(draft, previousCard) {
    return (card, fact) => {
      if (memoryDraft !== draft || !canProposeMemory) return;
      if (chatCard !== previousCard) return false;
      memoryDraft = null;
      chatCard = card.clarify ? {...card, proposedFact:fact} : card;
    };
  }
  let activeCall = null, proposal = null, toolResult = null;
  const seenProposals = new Set();

  let checkingStart = null;
  async function receiveProposal(item) {
    item.review = reviewProposal(item);
    if (!item.review) {
      checkingStart = null;
      proposal = item;
      realtime.event({...item, kind:'task', message:'Уточните действие и детали голосом. Ничего не выполнено.'});
      return decideProposal(item, {action:'clarify', task:0, text:''});
    }
    if (item.handsFree !== true || item.action !== 'start' || item.tool || item.preview || item.task !== 0 || !item.text) {
      checkingStart = null;
      proposal = item;
      return;
    }
    checkingStart = item;
    const valid = () => connected && voiceMode && !document.hidden && realtime.matches(item);
    const allowed = Capacitor.getPlatform() === 'android'
      ? await powerMicrophoneAllowed(() => host.powerCallState(), valid)
      : valid() && document.hasFocus();
    if (checkingStart !== item || !realtime.matches(item)) return;
    checkingStart = null;
    proposal = item;
    if (allowed && valid()) decideProposal(item, {action:'start', task:0, text:item.text});
  }

  async function decideProposal(item, decision) {
    if (proposal !== item) return;
    proposal = null;
    if (!realtime.matches(item)) return;
    const {callId, streamId, token} = item;
    try {
      await connection.request({type:'realtimeDecision', id:1, callId, streamId, token, ...decision});
    } catch (err) {
      if (realtime.matches(item)) showError(err.message);
    }
  }

  const realtime = realtimeTransport((...args) => connection.request(...args), () => activeCall, () => { checkingStart = proposal = toolResult = null; });

  function startCall() {
    if (activeCall || !connected || !callSession) return;
    const callId = crypto.randomUUID(), id = callSession.id;
    const ready = connection.request({type:'callStart', id, callId}, 15000).then(() => true, () => {
      if (activeCall?.callId === callId) {
        showError('Не удалось начать звонок. Проверьте соединение и повторите.');
        voiceMode = false;
      }
      return false;
    });
    chatCard = null;
    voiceOpenedAt = performance.now();
    activeCall = {id, callId, ready, started:voiceOpenedAt, controller:new AbortController()};
    memoryCard = null;
  }
  function finishCall() {
    if (!activeCall) return;
    const {id, callId, started, controller} = activeCall;
    proposal = null;
    chatAction = null;
    delegated = null;
    chatPending.length = 0;
    seenProposals.clear();
    realtime.stop();
    activeCall = null;
    memoryCard = null;
    controller.abort(connected ? 'closed' : 'offline');
    // On disconnect the server closes this UUID. Never replay callEnd on another socket.
    if (connected) connection.request({type:'callEnd', id, callId, durationMs:Math.round(performance.now() - started)}, 15000)
      .catch(err => { if (!err.disconnected) showError('Не удалось подтвердить завершение звонка.'); });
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
  let powerOpening = false;
  function finishForExit() {
    powerOpening = false;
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
    if (composer?.recordingMedia()) { showError("Завершите запись сообщения перед звонком."); return; }
    setCallView('full');
    if (voiceMode) return;
    speechError = '';
    const secretary = sessions.find(s => s.secretary);
    if (secretary && selected !== secretary.id) select(secretary.id);
    appsOpen = machineOpen = drawerOpen = settingsOpen = renameOpen = profileOpen = false;
    voiceMode = true;
  }
  let power;
  $: powerReady = connected && sessionsReceived && !!callSession;
  $: if (power && powerReady) power.check();

  function openPowerCall() {
    if (voiceMode) {
      workingSheet?.close();
      return setCallView('full');
    }
    // Child editors (including SwitchSettings) own drafts unknown to App.
    if (profileOpen || settingsOpen || machineOpen || notesOpen || todoOpen || limitsOpen ||
        recordingActive || composer?.recordingMedia() || editorOpen || renameOpen ||
        notesBusy || shareBusy || switching) {
      showError('Завершите запись или редактирование перед звонком.');
      return;
    }
    workingSheet?.close();
    downloadsOpen = false;
    openVoiceMode();
    powerOpening = voiceMode;
  }

  function cancelPowerLaunch() {
    power?.invalidate();
    if (powerOpening) endVoiceMode();
  }
  if (openSecretaryOnLaunch || (useSessionUrl && initialSession === null)) {
    if (!cached?.sessions?.find(s => s.id === cached.selected)?.secretary) cached = null;
  } else if (initialSession !== null && initialSession !== String(cached?.selected)) {
    cached = null;
  }
  const handoff = takeUpdate(__SECRETARY_BUILD_ID__, new URL(location.href), () => sessionStorage);
  const resumed = cacheChat ? handoff : null;
  if (resumed) cached = resumed;
  let historyLoading = false, historyLoaded = false, historyHasMore = false, historyLoadingOlder = false, historyVersion = 0;
  // Тихий автоповтор без кнопки: при ошибке read повторяем с растущей паузой, спиннер сверху остаётся видимым.
  let desktopNode = false, desktops = [];
  let nodes = [], revoked = [], nodesReady = false, initialNodeId, profileMachines = false;
  let historyHost = cached?.replyHost;
  let sessions = cached?.sessions ?? [], history = cached?.history ?? [], queue = resumed?.queue ?? [], selected = cached?.selected ?? null, message = resumed?.draft ?? '', error = '', connected = false;
  const showError = transientError(value => error = value);
  let rejectedApprovals = new Set(), dismissals = failureDismissals();
  function dismissFailures(items) {
    dismissals.close(items);
    dismissals = dismissals;
  }
  $: failures = clean && !waitingForMode ? cleanFailures(history, dismissals.closed) : [];
  let pendingApprovals = [], sessionUnavailable = false;
  if (cached) { historyLoaded = true; historyHasMore = cached.hasMore; }
  let voiceMessages = [], voiceStatus = '', videoInterval = '1', speaking = false, playing = false;
  const speech = createSpeechPlayer(value => { speaking = value; }, AudioContext, value => { playing = value; });
  function stopSpeech() { speech.stop(); if (connected) command({type:'speechStop'}); }
  function micPress() { speech.unlock(); stopSpeech(); }
  async function loadVideoInterval() {
    try { const response = await hostFetch('/settings/video'); if (!response.ok) throw new Error(await response.text()); videoInterval = (await response.json()).interval; }
    catch (err) { voiceStatus = `Не удалось загрузить настройку: ${err.message}`; }
  }
  async function saveVideoInterval(event) {
    const value = event.target.value;
    try { const response = await hostFetch('/settings/video', {method:'PUT', body:value}); if (!response.ok) throw new Error(await response.text()); videoInterval = value; voiceStatus = ''; }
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
    catch (err) { showError(`Не удалось получить общий контент: ${err.message}`); }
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
      if (item.error) showError(item.error);
      await share.acknowledge({id:item.id});
      await loadShared();
    } catch (err) { showError(`Не удалось получить общий контент: ${err.message}`); shared = []; }
    finally { shareBusy = false; }
  }
  $: secretarySession = sessions.find(s => s.secretary);
  // Share.pending survives navigation. Only the receiving document may acknowledge it.
  $: if (!switching && shared.length && secretarySession && !shareBusy) applyShared(shared[0], secretarySession);
  let limitsOpen = false, limits = null, limitsStatus = '';
  let limitsRead = 0, resetKey = null, resetting = false, resetStatus = '';
  let pendingResetStorage;
  function restoreReset(host) {
    pendingResetStorage = 'secretary:codex-reset-attempt' + (cacheChat ? '' : ':' + host);
    try { resetKey = sessionStorage.getItem(pendingResetStorage); } catch { resetKey = null; }
  }
  $: resetCount = limits?.rateLimitResetCredits?.availableCount;
  let opencodeLimits = null, opencodeLimitsStatus = '';
  let orcarouterLimits = null, orcarouterLimitsStatus = '';
  let profileOpen = false, appsOpen = false, downloadsOpen = false, instructionsDirty = false;
  let ownerName = '';
  let knowledgeHost;
  let fastMode = false;
  let experimentalMode = false, feedKnown = false;
  $: clean = !!current?.secretary && experimentalMode;
  $: waitingForMode = !feedKnown && (!current || current.secretary);

  function setFeedMode(enabled, initial = false) {
    if (!initial && !feedKnown) return;
    const changed = experimentalMode !== enabled;
    const first = !feedKnown;
    experimentalMode = enabled;
    feedKnown = true;
    const cachedClean = first && (history.some(m => m.cleanVisible) || returnToChat?.history.some(m => m.cleanVisible));
    if (!changed && !cachedClean) return;
    returnToChat = null;
    if (!sessions.some(s => s.id === selected && s.secretary)) return;
    // Drop both the old projection and in-flight reads. Filtered cursors cannot
    // be used to resume the full feed (or vice versa).
    workingSheet?.close();
    historyLoader.reset();
    history = [];
    historyLoaded = historyHasMore = false;
    historyVersion++;
    reportState = new Map();
    scrollRequest = null;
    setQueue([]);
    agentPreview = '';
    if (!initial && connected) historyLoader.open();
  }
  let todoOpen = false, todoRevision = 0;
  let intermediateReports = true;
  let notesOpen = false, notesRevision = 0, notesCount = 0, notesBusy = false;
  async function loadOwner() {
    // Имя не критично: при ошибке остаётся нейтральный «Профиль».
    try { const response = await hostFetch('/settings/owner'); if (!response.ok) throw new Error(await response.text()); ownerName = (await response.json()).name || ''; }
    catch {}
  }
  let interruptStates = {};
  // Тихая отправка: очередь видна на самом сообщении, fallback-кнопка — только при проблеме.
  let queueErrors = new Map();
  function setQueue(items) {
    queue = Array.isArray(items) ? items : [];
    if (queueErrors.size) queueErrors = new Map([...queueErrors].filter(([id, failure]) =>
      failure.sessionId !== selected || queue.some(item => item.id === id && !item.delivering && (!item.retrying || item.retry))));
  }
  let agentPreview = '', supportsPreview = false;
  let messageReceipts = false, optimisticMessages = false, scrollRequest = null;
  function lockHost() {
    receipts.clear();
    replies.resetHost();
    todoOpen = false;
    hostChanged = true;
    chatCard = null;
    memoryCard = null;
    pendingNodes = undefined;
    connection.disconnect();
  }
  async function hostFetch(url, options = {}) {
    if (!connected) throw new Error('Нет подключения к Host');
    const originalHost = historyHost;
    const headers = new Headers(options.headers);
    if (historyHost) headers.set('X-Secretary-Host', historyHost);
    const response = await fetch(url, {...options, headers});
    if (response.status === 409 && response.headers.has('X-Secretary-Host-Mismatch') && originalHost === historyHost) lockHost();
    if (historyHost !== originalHost) throw new Error('Подключён другой Host');
    return response;
  }
  setContext('hostFetch', hostFetch);
  const downloadMethods = Capacitor.PluginHeaders?.find(plugin => plugin.name === 'Downloads')?.methods ?? [];
  const downloads = setContext('downloads', createDownloads(hostFetch,
    Capacitor.isNativePlatform() ? registerPlugin('Downloads') : null, () => { downloadsOpen = true; }, downloadMethods.map(method => method.name)));
  const geo = setContext('geo', createGeo(hostFetch));
  const initialDocument = launchParams.get('artifact');
  let artifactId = /^[a-f0-9-]{36}$/.test(initialDocument) ? initialDocument : null;
  let artifactRevision = 0;
  function showArtifact(id) {
    artifactId = id;
    const url = new URL(location.href);
    if (id) url.searchParams.set('artifact',id);
    else url.searchParams.delete('artifact');
    window.history.replaceState(window.history.state,'',url);
  }
  setContext('openArtifact', showArtifact);
  let connectionEpoch = 0;
  function resendPhoto(id, row) {
    const host = historyHost, epoch = connectionEpoch;
    // The rendered album combines previews and originals. Send the original arrays.
    const source = history.find(m => m.cursor === row.cursor && m.clientMessageId === row.clientMessageId);
    const cancelled = () => !connected || !sessionsReceived || !historyLoaded || historyLoading ||
      sessionUnavailable || !messageReceipts || hostChanged || historyHost !== host || connectionEpoch !== epoch ||
      selected !== id || current?.id !== id || remote || !history.includes(source);
    if (source?.retryPhotoId && !cancelled()) scrollRequest = source.retryPhotoId;
    return retryCancelledPhoto(delivery, host, id, source, cancelled);
  }
  setContext('retryCancelledPhoto', {
    sent: (id, row) => photoRetried(historyHost, id, row.clientMessageId),
    send: resendPhoto,
  });
  setContext('visualAnswer', async (id,cursor,text)=>{
    const host = historyHost;
    const cancelled = ()=>!host || hostChanged || historyHost!==host || selected!==id || readOnly || !messageReceipts;
    if (cancelled() || !Number.isSafeInteger(cursor)) throw Error();
    await submitAnswer(host,id,cursor,text,key=>
      delivery.submit(id,key,()=>({text,mode:'steer',immediate:false}),undefined,{cancelled}));
  });
  // Components capture their key at mount so teardown still saves to the original Host.
  $: routeHost = cacheChat ? undefined : historyHost || null;
  setContext('storageKey', key => storageKey(key, routeHost));
  const apps = createApps(hostFetch);
  setContext('apps', apps);
  // Clean mode belongs to the Secretary chat. Its send positions must outlive
  // navigation because another message may leave the pending queue while away.
  let cleanTimeline = createCleanTimeline();
  let localOrder = 0;
  let sendOrder = createSendOrder();
  let restoredChecks = [];
  let uploadScope, receiptLookup = false, idempotentChat = false;
  async function lookupReceipt(id, clientMessageId) {
    if (!receiptLookup) return;
    const replyHost = historyHost, epoch = connectionEpoch;
    const result = await connection.request({type:'messageReceipt', replyHost, uploadScope, id, clientMessageId}, 15000);
    if (replyHost !== historyHost || epoch !== connectionEpoch || !connected) throw new Error('Подключение изменилось');
    if (result.received && selected === id) historyLoader.sync();
    return result.received;
  }
  const delivery = createDelivery({ready:false, lookup:lookupReceipt,
    onRestored:items => { restoredChecks = items; },
    confirmRequest:(id,key) => connection.confirmSend(id,key),
    recoveryScope:() => idempotentChat && receiptLookup && historyHost && uploadScope && !hostChanged && historyHost+':'+uploadScope,
    uploadHost:() => historyHost, uploadScope:() => uploadScope, supportsOptimistic: () => optimisticMessages, supportsReceipts: () => messageReceipts, request: async (value, timeout, late) => {
    const reply = await connection.request(value, timeout, late);
    if (value.type === 'send' && value.id === selected) acknowledgeRequest(value.clientMessageId);
    return reply;
  }, fetch: hostFetch, onChange: items => { preparing = items; }, revoke: url => URL.revokeObjectURL(url)});
  const interruptFeedback = createInterruptFeedback({onChange: (id, state) => { interruptStates = {...interruptStates, [id]:state}; }});
  let lastInteraction = performance.now();
  function updateBlocked() {
    if (!connected || connection.pending || !sessionsReceived || !current || sessionUnavailable || !historyLoaded ||
        historyLoading || historyLoadingOlder || !messageList || replyTarget) return true;
    // Shared hosted origins must reload from the authenticated Host, never from another account’s snapshot.
    if (!cacheChat && (messageList.readingPosition() || returnToChat || message.trim())) return true;
    if (voiceMode || speaking || playing || voiceMessages.length || composer?.busyForUpdate() ||
        drafts.busy || attachmentDrafts.size || images.length || preparing.length || shareBusy || shared.length ||
        Object.values(interruptStates).some(state => state?.pending)) return true;
    if (overlay || notesBusy || notesOpen || machineOpen || renameOpen || settingsOpen || profileOpen || sheetOpen ||
        appsOpen || downloadsOpen || downloads.busy() || drawerOpen || limitsOpen || resetting || pendingApprovals.length) return true;
    return document.hidden || !navigator.onLine || performance.now() - lastInteraction < 1200 ||
      document.activeElement?.matches('input, textarea, [contenteditable=true]') ||
      window.getSelection()?.type === 'Range' ||
      document.querySelector('iframe:not([data-visual]), .visual[data-dirty], dialog[open], [aria-modal="true"], input[type=password], button:active') ||
      [...document.querySelectorAll('audio,video')].some(media => !media.paused);
  }
  function updateSnapshot() {
    if (!cacheChat) return null;
    const position = messageList.readingPosition();
    return {
      selected, sessions, replyHost:historyHost, queue, draft:current?.secretary && /запомни|забудь|памят/iu.test(message) ? '' : message, position,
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
      cancelPowerLaunch();
      if (edits.size && !hostChanged) error = 'Связь прервалась. Сверим изменения после подключения.';
      sessionChanges.clear();
      sessionRevision = undefined; repairing = false;
      drawerError = '';
      connectionEpoch++;
      desktopNode = false;
      desktops = [];
      knowledgeHost = undefined;
      chatCard = null;
      memoryDraft = null;
      memoryCard = null;
      pendingNodes = undefined;
      frameHost = phoneHost = phoneAllHost = false;
      trustScope = undefined;
      remotePhone = false;
      android.reset();
      geo.connect(null);
      clearTimeout(attemptTimer);
      voiceDelivery.setConnected(false);
      reconnecting = false;
      replies.disconnect(); sessionsReceived = false;
      delivery.setReady(false);
      pendingApprovals = []; connected = nodesReady = false; finishCall(); messageReceipts = false; supportsPreview = false; agentPreview = ''; for (const id of voiceTimings.keys()) finishVoiceTiming(id); speech.stop(); interruptFeedback.disconnect(); },
    onMessage: handleMessage,
  });
  let androidStatus = '', phoneHost = false, phoneAllHost = false, phoneAllApk = false, profilePhone = false;
  let phoneState = {active:false, pending:false, apps:[], ready:false};
  let trustScope, trustApk = false, remotePhone = false, checkingPhone = false;
  let menuScan = false, frameApk = false, frameHost = false;
  const androidPlugin = Capacitor.isPluginAvailable('AndroidActions') ? registerPlugin('AndroidActions') : null;
  function restorePhone() {
    if (connected && !hostChanged && !overlay && trustApk && trustScope) android.restore(trustScope);
  }
  async function checkRemotePhone() {
    const epoch = connectionEpoch;
    const result = await connection.request({type:'androidTrustedStatus'},3000).catch(() => null);
    if (epoch === connectionEpoch) remotePhone = result?.remote === true;
    return epoch === connectionEpoch && remotePhone ? result.registration : undefined;
  }
  const android = androidActions(androidPlugin,
    connection.request, status => androidStatus = status, state => { phoneState = state; if (!state.active) androidStatus = ''; });
  androidPlugin?.controlInfo().then(info => {
    trustApk = info?.trusted === true && info.turnRevocation === true;
    android.localTrust(info?.remembered);
    phoneAllApk = info?.allApps === true;
    menuScan = info?.menuScan === true;
    frameApk = info?.screenshot === true;
    restorePhone();
  }).catch(() => {});
  $: phone = {...phoneState, trustHost:!!trustScope, trustAvailable:trustApk && !!trustScope && !overlay, remotePhone, frames:frameHost && frameApk, menuReader:menuScan ? androidPlugin : null, host:phoneHost, allHost:phoneAllHost, allApk:phoneAllApk, apk:!!androidPlugin, status:androidStatus,
    main:!!current?.secretary, calling:voiceMode, scope:hostChanged ? null : historyHost, chat:selected,
    canSwitch:connected && sessionsReceived && !hostChanged && !voiceMode && !recordingActive &&
      !switching && !shareBusy && !current?.secretary && !!secretarySession,
    request:current?.secretary ? message.trim() : '',
    busy:!!images.length || !!preparing.length || current?.status === 'running' || !!queue.length,
    eligible:!!current?.secretary && !voiceMode && !readOnly};
  $: if (!profileOpen) profilePhone = false;
  function openPhone() {
    profilePhone = true;
    openProfile();
  }
  function onphone(mode, text) {
    if (mode === 'restore') return restorePhone();
    if (mode === 'remote') return checkRemotePhone();
    if (mode === 'off') return android.configure('off');
    if (mode === 'main') {
      if (!profileOpen || !phone.canSwitch || phone.active || phone.pending) return;
      openSecretary();
      openPhone();
      return;
    }
    if (mode === 'launch') {
      if (!profileOpen || !connected || !current?.secretary || readOnly || voiceMode) return;
      const request = phoneLaunch(phone, text);
      if (!request) return;
      const grant = android.takeMessageRegistration();
      if (!grant) return;
      const id = crypto.randomUUID();
      const sent = {localOrder:++localOrder, id, sessionId:selected, text:request, images:[], immediate:false};
      if (message.trim() === text.trim()) {
        sent.draftId = drafts.take(selected);
        message = '';
      }
      profileOpen = false;
      scrollRequest = id;
      void delivery.send(sent, grant);
      return;
    }
    if (mode === 'frames' && (!phone.frames || phone.active)) return;
    if (mode === 'all' && (!phoneAllApk || !phoneAllHost || phone.active)) return;
    if (mode === 'chat') { profileOpen = false; return; }
    if (phone.eligible && connected && !hostChanged && phoneHost && !phone.pending) {
      if (text?.remember && !phone.trustAvailable) return;
      androidStatus = '';
      android.configure(mode, text?.remember ? {...text,scope:trustScope} : undefined);
    }
  }
  let readSync = false, unread = {};
  $: unreadTotal = sessions.reduce((sum, s) => sum + (s.hidden || (s.internal && !s.secretary) ? 0 : unread[s.id] ?? 0), 0);
  let loadDiagnostics = null;
  const receipts = replyReceipts();
  const replies = createReplyNotifications({
    diagnostics: load => loadDiagnostics = load,
    onSeen(id, cursor, seenAt) {
      receipts.record(id, cursor, seenAt);
      if (id === selected) history = history.map(m => m.cursor === cursor ? receipts.apply(id, m) : m);
    },
    hosted: !cacheChat,
    request: value => connection.request(value, 15000),
    native: Capacitor.isNativePlatform(),
    open: cursor => {
      window.focus();
      replyTarget = cursor ?? null;
      openSecretary();
    },
  });
  // Commands whose only visible result is a broadcast (sessions, message) or an error.
  const command = value => {
    if (value.type === 'voiceTiming' || value.type === 'speechStop') return connection.request(value).catch(() => {});
    const finish = showError.pending();
    return connection.request(value).then(() => finish(), err => finish(err.message));
  };
  async function queueCommand(type, messageId) {
    const id = selected, host = historyHost;
    try {
      await connection.request({type, id, messageId});
      if (host !== historyHost) return;
      if (queueErrors.delete(messageId)) queueErrors = new Map(queueErrors);
    } catch (err) {
      if (host !== historyHost) return;
      if (id !== selected || !historyLoaded || historyLoading || queue.some(item => item.id === messageId && !item.delivering && (!item.retrying || item.retry))) {
        queueErrors = new Map(queueErrors).set(messageId, {sessionId:id, message:deliveryError(err)});
      } else showError(err.message);
    }
  }
  function sendQueued(id) {
    // Статус мог измениться до перерисовки кнопки.
    const item = queue.find(item => item.id === id);
    if (current?.switchOffer || item?.retry?.retryAt > Date.now()) return;
    const sessionStatus = sessions.find(session => session.id === selected)?.status;
    if (!item || !shouldShowSendNow({...item, sessionStatus})) return;
    if (item.report) return command({type:'sendQueued', id:selected, messageId:id});
    return queueCommand('sendQueued', id);
  }
  async function decideApproval(kind, id, approved, password) {
    const hide = clean && !approved;
    const key = `${kind}:${id}`, host = historyHost;
    if (hide) rejectedApprovals = new Set(rejectedApprovals).add(key);
    try {
      await connection.request({type:`${kind}${approved ? 'Approve' : 'Reject'}`,
        [kind === 'skill' ? 'skillId' : 'sudoId']:id, ...(password ? {password} : {})});
    } catch (err) {
      if (!hide) throw err;
      if (host !== historyHost) return;
      rejectedApprovals.delete(key);
      rejectedApprovals = new Set(rejectedApprovals);
      showError('Не удалось подтвердить отказ. Проверьте соединение.');
    }
  }
  // Между страницами звонок может завершиться или получить первую реплику.
  let callsDuringRead;
  const historyLoader = createHistoryLoader({
    selected: () => selected,
    history: () => history,
    target: () => replyTarget,
    position: resumed?.position,
    request: (value, timeout) => connection.request(value, timeout),
    setQueue,
    loading(mode) {
      callsDuringRead = mode ? new Map() : undefined;
      historyLoadingOlder = mode === 'older';
      historyLoading = mode !== null && !historyLoadingOlder;
    },
    commit({messages, hasMore, replace, missing}) {
      if (experimentalMode && sessions.some(s => s.id === selected && s.secretary))
        messages = messages.filter(isCleanMessage);
      messages = messages.map(m => receipts.apply(selected, m));
      // Страница может прийти уже в другой экземпляр списка после возврата из меню.
      if (historyLoadingOlder) messageList?.beforePrepend();
      history = callsDuringRead?.size ? messages.map(m => {
        const change = m.kind === 'call' && callsDuringRead.get(m.callId);
        return change ? {...m, ...change, hasTurns:m.hasTurns || change.hasTurns} : m;
      }) : messages;
      historyLoaded = true;
      if (hasMore !== undefined) historyHasMore = hasMore;
      if (replace) historyVersion++;
      if (missing) {
        replyTarget = null;
        showError('Ответ из уведомления недоступен');
      }
    },
  });
  let draftBusy = false;
  const drafts = createDrafts({inDelivery:(id, draftId) => preparing.some(item => item.sessionId === id && item.draftId === draftId) ||
      voiceMessages.some(item => item.id === id && item.draftId === draftId),
    onBusy: busy => draftBusy = busy, request: value => connection.request(value), selected: () => selected, setText: text => { message = text; }, onError: showError});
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
  let sectionChat;
  $: sectionOpen = appsOpen || downloadsOpen || profileOpen;
  $: preserveChatPosition(sectionOpen);

  async function preserveChatPosition(open) {
    if (open) {
      if (messageList) {
        sectionChat = {id:selected, position:messageList.readingPosition()};
        // При повторном монтировании не прокручивать к уже отправленному вопросу.
        scrollRequest = null;
      }
      return;
    }
    const saved = sectionChat;
    sectionChat = null;
    if (!saved) return;
    await tick();
    if (!sectionOpen && selected === saved.id && !scrollRequest && !replyTarget)
      messageList?.restorePosition(saved.position);
  }

  let returnToChat = resumed?.back && {...resumed.back, reportState:new Map(resumed.back.reportState)};
  let reportState = new Map(resumed?.reports);
  $: working = workingAgents(sessions);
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
      android.leaveSession();
      showError();
      if (selected !== null) drafts.save(selected);
      chatCard = null;
      memoryCard = null;
      if (selected !== null && images.length) attachmentDrafts.set(selected, images);
      images = attachmentDrafts.get(id) ?? [];
      attachmentDrafts.delete(id);
      history = []; queue = []; agentPreview = ''; scrollRequest = null; message = '';
      machineOpen = false;
      selected = id;
      drafts.select(id);
    }
    historyLoaded = false; historyHasMore = false; drawerOpen = false;
    if (returnToChat?.id === id) {
      const saved = returnToChat;
      returnToChat = null;
      reportState = saved.reportState;
      history = saved.history.map(m => receipts.apply(selected, m));
      historyLoader.reset(saved.position, true);
      historyVersion++;
      historyHasMore = saved.historyHasMore;
      historyLoaded = true;
      if (saved.position != null) tick().then(() => { if (selected === id) messageList?.restorePosition(saved.position); });
      historyLoader.sync();
    } else {
      reportState = new Map();
      historyLoader.reset(undefined, true);
      historyLoader.open();
    }
  }
  let sessionsReceived = false, sessionRevision, repairing = false;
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
  // Older Hosts send the machine list immediately before hello.
  let pendingNodes;
  let acceptedRequest, lastAccepted, acceptanceTimer;
  $: if (!clean || !connected) acceptedRequest = null;
  function acknowledgeRequest(id) {
    if (!clean || !connected || !id || id === lastAccepted) return;
    lastAccepted = acceptedRequest = id;
    clearTimeout(acceptanceTimer);
    acceptanceTimer = setTimeout(() => { acceptedRequest = null; }, 4000);
  }
  function handleMessage(msg) {
    if (!cacheChat && !connected && msg.type !== 'hello') {
      if (msg.type === 'nodes') pendingNodes = msg;
      return;
    }
    if (msg.type === 'ownerMemory' || msg.type === 'ownerShortcut') {
      if (hostChanged || !connected) return;
      if (msg.callId) {
        if (activeCall?.callId === msg.callId) memoryCard = msg;
      } else if (current?.secretary && (!activeCall || msg.type === 'ownerShortcut')) {
        chatCard = msg;
        rememberCard(msg);
      }
      return;
    }
    if (msg.type === 'android_turn_end') return android.endTurn(msg.registration,msg.trustTurn);
    if (msg.type === 'android_revoke') return android.revokedByHost(msg.registration);
    if (msg.type === 'android_action') return android.receive(msg);
    if (msg.type === 'realtime') {
      if (msg.kind === 'toolResult') {
        if (realtime.matches(msg)) toolResult = {value:msg.value, notice:msg.notice};
        return;
      }
      if (msg.kind === 'proposal') {
        if (realtime.matches(msg) && !seenProposals.has(msg.token)) {
          seenProposals.add(msg.token);
          void receiveProposal(msg);
        }
        return;
      }
      if (msg.kind === 'dismiss') {
        if (checkingStart?.token === msg.token && realtime.matches(msg)) checkingStart = null;
        if (proposal?.token === msg.token && realtime.matches(msg)) proposal = null;
        return;
      }
      if (msg.kind === 'error' && realtime.matches(msg)) checkingStart = proposal = null;
      return realtime.event(msg);
    }
    if (msg.type === 'approvals') pendingApprovals = msg.approvals || [];
    if (msg.type === 'intermediateReports') { intermediateReports = msg.enabled; return; }
    if (msg.type === 'fastMode') { fastMode = msg.enabled === true; return; }
    if (msg.type === 'experimentalMode') { replies.receive(msg); setFeedMode(msg.enabled === true); return; }
    if (msg.type === 'unreadCounts' && readSync) { unread = msg.counts; return; }
    if (msg.type === 'secretary_reply' || msg.type === 'replySeen') replies.receive(msg);
    if (msg.type === 'artifact_changed' && msg.id === artifactId) artifactRevision++;
    if (msg.type === 'hello') {
      frameHost = msg.androidScreenshot === true;
      phoneHost = msg.androidControl === 3;
      phoneAllHost = msg.androidAllApps === true;
      desktopNode = msg.desktopNode === 1;
      artifactRevision++;
      if (connected) return;
      clearTimeout(attemptTimer);
      reconnecting = false;
      // A shared gateway may reconnect this document to another database with matching thread IDs.
      if (historyHost !== undefined && historyHost !== msg.replyHost &&
          (!cacheChat || pendingInput || notesBusy || drafts.busy || attachmentDrafts.size || voiceMessages.length ||
           voiceMode || composer?.busyForUpdate() || shareBusy || shared.length || todoOpen || notesOpen || profileOpen)) {
        lockHost();
        return;
      }
      if (uploadScope !== undefined && uploadScope !== msg.uploadScope) {
        lockHost();
        return;
      }
      receiptLookup = msg.receiptLookup === 1;
      idempotentChat = msg.idempotentChat === 1;
      uploadScope = msg.uploadScope;
      hostChanged = false;
      knowledgeHost = msg.knowledgeAccess === true && typeof msg.replyHost === 'string' ? msg.replyHost : undefined;
      fastMode = msg.fastMode === true;
      const restored = failureDismissals(msg.replyHost, msg.failureProfile);
      if (restored.key !== dismissals.key || historyHost !== msg.replyHost) dismissals = restored;
      setFeedMode(msg.experimentalMode === true, true);
      intermediateReports = msg.intermediateReports !== false;
      if (historyHost !== msg.replyHost) {
        rejectedApprovals = new Set();
        cleanTimeline = createCleanTimeline();
        sendOrder = createSendOrder();
        // Cursors are local to a database. Never merge cached rows into another Host.
        if (historyHost !== undefined) replyTarget = null;
        returnToChat = null;
        historyLoader.reset();
        // A saved draft still belongs to the previous Host. Clear before enabling
        // sends, even if the new Host never answers the draft request.
        if (historyHost !== undefined || (resumed && historyHost === resumed.replyHost)) {
          message = '';
          reportState = new Map();
        }
        unread = {};
        ownerName = '';
        videoInterval = '1';
        receipts.clear();
        historyHost = msg.replyHost;
        history = [];
        historyLoaded = historyHasMore = false;
        historyVersion++;
        queueErrors = new Map();
        setQueue([]);
        try { localStorage.removeItem('last-chat'); } catch {}
      }
      if (requestedHost && requestedHost !== msg.replyHost) replyTarget = null;
      requestedHost = null;
      readSync = msg.readSync === true;
      if (!readSync) unread = {};
      replies.receive(msg);
      restoreReset(msg.replyHost);
      connected = true;
      restoreCard();
      trustScope = phoneHost && msg.androidTurnRevocation === true && /^[a-f0-9]{64}$/.test(msg.androidTrustScope) ? msg.androidTrustScope : undefined;
      restorePhone();
      geo.connect(historyHost);
      if (pendingNodes) {
        handleMessage(pendingNodes);
        pendingNodes = undefined;
      }
      loadVideoInterval();
      loadOwner();
      optimisticMessages = msg.optimisticMessages === 1;
      messageReceipts = msg.messageReceipts === 1;
      supportsPreview = msg.agentPreview === 1;
      delivery.setReady(true);
      if (voiceMode && !powerOpening) startCall();
      voiceDelivery.setConnected(true);
      apps.refresh(); notesRevision++; drafts.reconnect(msg.draftVersions === 1); camera.reconnect();
      if (selected !== null) {
        if (historyLoaded) historyLoader.sync();
        else historyLoader.open();
      }
      updates.check();
      return;
    }
    if (msg.type === 'agent_preview') {
      if (!clean && supportsPreview && msg.sessionId === selected) agentPreview = msg.text ?? '';
      return;
    }
    if (camera.receive(msg)) return;
    drafts.receive(msg, document.activeElement?.id === 'message');
    if (msg.type === 'apps_changed' || (msg.type === 'message' && msg.message.preview?.id)) apps.refresh();
    if (msg.type === 'todosChanged') todoRevision++;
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
      if (!voiceMode && !overlay) showError(speechError);
    }
    if (msg.type === 'nodes') {
      nodes = msg.nodes.filter(node => node.mode !== 'desktop');
      desktops = msg.nodes.filter(node => node.mode === 'desktop');
      revoked = msg.revoked ?? [];
      nodesReady = true;
    }
    if (msg.type === 'sessions' || msg.type === 'sessionDelta') {
      const next = msg.type === 'sessions' ? msg.sessions : applySessionDelta(sessions, sessionRevision, msg);
      if (!next) {
        if (!repairing) {
          repairing = true;
          connection.request({type:'refreshSessions'}, 10000).catch(() => {
            repairing = false;
            if (connected) error = 'Не удалось обновить список чатов';
          });
        }
        return;
      }
      repairing = false;
      sessionRevision = msg.revision;
      sessions = next;
      drawerError = '';
      decisions.sync(sessions);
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
      if (experimentalMode && sessions.some(s => s.id === selected && s.secretary) && !isCleanMessage(m)) return;
      if (clean && m.kind === 'user') acknowledgeRequest(m.clientMessageId);
      if (current?.secretary && m.kind === 'agent' && !m.progress) geo.refresh();
      if (m.kind === 'error' || (m.kind === 'agent' && !m.progress && m.text)) agentPreview = '';
      if (m.kind === 'call' && m.durationMs != null && callsDuringRead) {
        callsDuringRead.set(m.callId, {durationMs:m.durationMs, hasTurns:m.hasTurns || callsDuringRead.get(m.callId)?.hasTurns || false});
      }
      history = receiveMessage(history, receipts.apply(selected, m));
      // Отмена приходит раньше обновлённой очереди.
      if (m.report && m.queueId != null) setQueue(queue.filter(item => item.id !== m.queueId));
    }
    if (msg.type === 'queue' && msg.sessionId === selected) setQueue(msg.items);
    if (msg.type === 'interrupt_result') interruptFeedback.result(msg.sessionId, msg.requestId, msg.outcome);
    if (msg.type === 'error' && (msg.sessionId == null || msg.sessionId === selected)) showError(msg.message);
  }
  async function submit(immediate = false, video = null) {
    if (!current || readOnly || (video && sessions.find(s => s.id === video.id)?.node_id != null)) return;
    const attachments = video ? [video] : images;
    const text = video ? '' : message.trim();
    if (!text && !attachments.length) return;
    showError();
    const saveMemory = /^да, сохрани в память$/iu.test(text);
    if (current.secretary && (saveMemory || /^отмени изменение памяти$/iu.test(text))) {
      if (attachments.length || immediate) return showError('Отправьте ответ отдельно, без вложений и прерывания.');
      const input = message, id = selected, epoch = connectionEpoch;
      const card = chatCard, generation = drafts.generation;
      const decision = canProposeMemory && !artifactId && !memoryDraft &&
        chatOwnerCard?.decideText(card?.token, saveMemory);
      if (!decision) return showError('Откройте карточку памяти и проверьте предложение перед ответом.');
      if (await decision && selected === id && epoch === connectionEpoch && chatCard === card &&
          drafts.generation === generation && message === input) {
        message = '';
        scheduleDraft('');
        drafts.save(id);
      }
      return;
    }
    if (phone.ready && phone.eligible && !attachments.length && !text.startsWith('/')) {
      openPhone();
      return;
    }
    let phoneGrant;
    const route = phoneRoute(text, phone, !!attachments.length || immediate || !!preparing.length ||
      current.status === 'running' || !!queue.length);
    if (route) {
      if (route === 'blocked') return showError('Откройте управление телефоном в основном чате после завершения хода, без вложений.');
      if (route === 'profile' && !phone.apk && trustScope && trustedRequest(text)) {
        if (checkingPhone) return;
        const id = selected, epoch = connectionEpoch;
        checkingPhone = true;
        phoneGrant = await checkRemotePhone();
        checkingPhone = false;
        if (id !== selected || epoch !== connectionEpoch || message.trim() !== text || images.length ||
            !phone.eligible || phone.busy || !connected || profileOpen || hostChanged) return;
        if (!phoneGrant) { openPhone(); return; }
      } else {
        if (route === 'profile') { openPhone(); return; }
        onphone(route);
        message = ''; scheduleDraft(''); drafts.save(selected);
        return;
      }
    }
    if (attachments.length && !canAttach) {
      showError('Изображения на удалённой машине доступны только для Codex');
      return;
    }
    const imageError = remote && nodeImageError(nodeImageLimit, attachments.length);
    if (imageError) return showError(imageError);
    if (current.secretary && attachments.length && /^(?:секретарь[, ]+)?(?:запомни|забудь|(?:исправь|поправь|измени|сохрани) в памяти)|[,;.!—]\s*(?:и )?запомни/iu.test(text)) {
      showError('Отправьте команду памяти отдельно, без вложений.');
      return;
    }
    if (text === '/compact') {
      if (!connected) { showError('Для /compact нужно подключение к серверу'); return; }
      if (attachments.length) { showError('Команду /compact нельзя отправить с вложениями'); return; }
      if (current?.status === 'running') { showError('Сессия работает'); return; }
      const id = selected;
      try { await connection.request({type:'compact', id}); if (selected === id && message.trim() === '/compact') { message = ''; scheduleDraft(''); } } catch (err) { if (selected === id) showError(err.message); }
      return;
    }
    if (!video && !attachments.length && current.secretary && android.handle(text)) {
      message = ''; scheduleDraft(''); drafts.save(selected);
      return;
    }
    const sent = {localOrder:++localOrder, id:crypto.randomUUID(), sessionId:video ? video.id : selected, text, images:attachments, remote, immediate};
    if (!immediate) sent.mode = 'steer';
    if (!video) {
      sent.draftId = drafts.take(selected);
      message = '';
      images = [];
    }
    if (!interruptStates[sent.sessionId]?.pending) interruptFeedback.clear(sent.sessionId);
    if (sent.sessionId === selected) scrollRequest = sent.id;
    if (phone.trusted && phone.eligible && !phone.busy && !immediate && !attachments.length && trustedRequest(text))
      phoneGrant = android.trustedRegistration();
    await delivery.send(sent, phoneGrant);
  }
  function retryPreparing(id) {
    const item = preparing.find(entry => entry.id === id);
    // При потере подтверждения только Host знает, была ли принята первая отправка.
    if (item?.remote && !item.uncertain) {
      const error = nodeImageError(nodeImageLimit, item.images.length);
      if (error) return showError(error);
    }
    return delivery.retry(id);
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
  function updateVoice(key, changes) {
    voiceMessages = voiceMessages.map(v => v.key === key ? {...v, ...changes} : v);
  }
  const voiceDelivery = createVoiceDelivery({
    items:() => voiceMessages, update:updateVoice, discard:discardVoice,
    forget:delivery.forget, request:connection.request, send:deliverVoice,
  });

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
    if (item.kind === 'voice') return voiceDelivery.retry(item);
    return deliverVoice(item);
  }
  async function deliverVoice(item) {
    const call = item.speech ? activeCall : null;
    if (item.speech && !call) return;
    const update = changes => updateVoice(item.key, changes);
    if (item.kind === 'voice') update({error:''});
    else {
      if (!call && item.id === selected) {
        scrollRequest = item.key;
        if (item.images?.length && item.text) item.draftId = drafts.take(item.id);
      }
      voiceMessages = [...voiceMessages, {localOrder:++localOrder, ...item, kind:'voice', error:'', afterCursor:item.id === selected ? (history.at(-1)?.cursor ?? 0) : 0}];
    }
    const cancelled = () => !voiceMessages.some(v => v.key === item.key);
    let transcript = item.transcript;
    const pendingDraft = call ? (chatPending.at(-1) ?? chatAction) : null;
    try {
      const delivered = await delivery.submit(item.id, item.key, async cancelledSignal => {
        if (phoneCommand(item.text)) throw Error('Откройте «Управление телефоном» в профиле');
        const signal = AbortSignal.any([AbortSignal.timeout(180000), cancelledSignal, item.signal, call?.controller.signal].filter(Boolean));
        if (call && !await call.ready) throw new Error('Звонок не начался');

        if (!transcript) {
          const wav = await item.wav;
          if (!wav) throw new Error('Не услышал речь');
          const response = await hostFetch('/voice', {method:'POST', headers:{'Content-Type':'audio/wav'}, body:wav, signal});
          if (!response.ok) throw new Error('Не удалось распознать речь. Повторите отправку.');
          transcript = (await response.json()).text;
          if (!transcript) throw new Error('Речь не распознана');
          update({transcript});
        }
        if (phoneCommand(transcript)) {
          throw Error('Откройте «Управление телефоном» в профиле');
        }
        if (item.timing) item.timing.recognized = performance.now();
        const text = voiceText([item.text?.trim(), transcript].filter(Boolean).join('\n\n'), item.seconds);
        if (item.images?.length) {
          const sent = {images:item.images, text, immediate:false, draftId:item.draftId};
          try {
            return await delivery.prepareAttachments(sent, () => {
              update({images:sent.images, uploadedCount:sent.images.filter(image => image.uploaded).length});
            }, cancelled, signal);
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
        if (!item.text && !item.images?.length && sessions.some(s => s.id === item.id && s.secretary) && android.handle(transcript, true)) {
          discardVoice(item);
          return false;
        }
        if (item.timing) voiceTimings.set(item.key, item.timing);
        update({dispatching:true});
        return true;
      }, {live:!!call, cancelled});
      if (!delivered) return;
      if (call || !optimisticMessages || (!retainCleanSend(item.id, selected, experimentalMode, connected) && (item.id !== selected || confirmed.has(item.key)))) discardVoice(item);
      else update({acknowledged:true});
    } catch (err) {
      if (item.timing) { if (!voiceTimings.has(item.key)) voiceTimings.set(item.key, item.timing); finishVoiceTiming(item.key); }
      if (call && voiceDelivery.recover(item.key, call, err)) return;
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
    if (current?.id !== selected || current?.status !== 'running' || !current.interruptTarget || !connected) return;
    const id = selected, requestId = crypto.randomUUID(), interruptTarget = current.interruptTarget;
    if (!interruptFeedback.start(id, requestId)) return;
    speech.stop();
    try { interruptFeedback.ack(id, requestId, (await connection.request({type:'interrupt', id, requestId, interruptTarget})).accepted); }
    catch (err) { if (!err.disconnected) interruptFeedback.fail(id, requestId, err.message); }
  }
  let edits = new Map(), drawerError = '';
  const sessionChanges = sessionEdits({
    request: connection.request,
    change: next => edits = next,
    failed: (err, cmd) => {
      const reason = err.uncertain ? 'Нет подтверждения. Сверьте список чатов.' : err.message;
      if (drawerOpen) drawerError = reason;
      else error = reason;
      if (cmd.type === 'rename' && selected === cmd.id && !renameOpen && !err.uncertain) renameOpen = true;
    },
    refresh: () => connection.request({type:'refreshSessions'}, 10000).catch(() => {
      error = 'Не удалось обновить список чатов';
    }),
  });
  $: displaySessions = previewSessions(sessions, edits);
  function setHidden(session, hidden) {
    if (!connected || !sessionsReceived) return;
    drawerError = '';
    sessionChanges.submit({type:'visibility', id:session.id, hidden});
  }
  function openSettings() { initialNodeId = undefined; settingsOpen = true; }
  function newThread(nodeId) {
    profileOpen = false;
    initialNodeId = nodeId;
    settingsOpen = true;
  }
  function openRename() { newName = title; settingsOpen = false; renameOpen = true; }
  function rename() {
    if (!connected || !sessionsReceived || edits.has(selected) || !newName.trim()) return;
    error = '';
    sessionChanges.submit({type:'rename', id:selected, name:newName.trim()});
    renameOpen = false;
  }
  async function createThread({harness, model, reasoning, name, folder, nodeId}) {
    if (!current) return;
    try {
      const {id} = await connection.request({type:'create', harness, model, reasoning, folder:folder.trim(), nodeId});
      if (name.trim()) await connection.request({type:'rename', id, name});
      settingsOpen = false; select(id);
    } catch (err) { showError(err.message); }
  }
  let profileAgent = null;
  let switchLocks = new Map();
  const decisions = decisionLocks(async command => {
    const reply = await connection.request(command, 15000);
    if (command.type === 'switchDecision') sessions = applySwitchReply(sessions, command, reply);
  }, locks => switchLocks = locks);

  async function decideSwitch(id, offer, decision) {
    if (!sessionsReceived) throw new Error('Дождитесь обновления списка агентов');
    const currentOffer = sessions.find(s => s.id === id)?.switchOffer;
    if (currentOffer?.queueId !== offer.queueId || currentOffer.version !== offer.version) return;
    await decisions.send(id, offer, decision);
  }

  let profileStart = 'main', scheduleChatId = null;
  function openShortcut({destination,callId}) {
    if (!connected || hostChanged || profileOpen || settingsOpen || notesOpen || notesBusy ||
        machineOpen || renameOpen || sheetOpen || appsOpen || downloadsOpen || todoOpen || limitsOpen || editorOpen)
      return 'Сначала закройте открытый экран или редактор.';
    if (!current?.secretary && destination === 'notes') {
      if (composer?.busyForUpdate() || !sessions.some(s => s.secretary)) return 'Вернитесь в основной чат, чтобы открыть его заметки.';
      openSecretary();
    }
    if (callId) memoryCard = null;
    else chatCard = null;
    if (voiceMode) setCallView(destination === 'calls' ? 'full' : 'ball');
    if (destination === 'notes') notesOpen = true;
    if (destination === 'chats') drawerOpen = true;
    if (destination === 'chat' && !voiceMode) openSettings();
    if (destination === 'schedules' || (destination === 'calls' && !voiceMode)) openProfile(false, null, destination);
  }
  function openProfile(machines = false, agentId = null, start = 'main', chatId = null) {
    scheduleChatId = chatId;
    profileStart = start;
    profileAgent = agentId;
    profileMachines = machines;
    drawerOpen = false;
    profileOpen = true;
  }
  async function loadLimits() {
    const read = ++limitsRead;
    try {
      const response = await hostFetch('/codex/limits', { signal: AbortSignal.timeout(20_000) });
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
      const response = await hostFetch('/codex/limits/reset', { method: 'POST', headers: { 'Idempotency-Key': resetKey }, signal: AbortSignal.timeout(20_000) });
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
      const response = await hostFetch('/opencode/limits');
      if (!response.ok) throw new Error(await response.text());
      opencodeLimits = await response.json(); opencodeLimitsStatus = '';
    } catch (err) { opencodeLimitsStatus = `Не удалось загрузить: ${err.message || err}`; }
  }
  async function loadOrcarouterLimits() {
    try {
      const response = await hostFetch('/orcarouter/limits');
      if (!response.ok) throw new Error(await response.text());
      orcarouterLimits = await response.json(); orcarouterLimitsStatus = '';
    } catch (err) { orcarouterLimitsStatus = `Не удалось загрузить: ${err.message || err}`; }
  }
  let showProgress;
  $: showProgress = progressEnabled(routeHost);
  let resumedProgress;
  function changeProgress(value) {
    // A snapshot cannot tell whether an earlier tool is still active. Wait for fresh progress.
    if (value && current?.status === 'running') {
      resumedProgress = {id:selected, since:current.runningSince, through:history.at(-1)?.cursor ?? 0};
    }
    showProgress = value;
    if (!saveProgress(value, routeHost)) showError('Настройка действует до перезагрузки. Хранилище браузера недоступно.');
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
  $: confirmed = clean ? accepted : new Set([...accepted, ...queue.map(item => item.clientMessageId)]);
  $: restoredHere = connected && !hostChanged ? restoredChecks.filter(item => item.session === selected) : [];
  $: for (const item of restoredHere) {
    if (confirmed.has(item.id)) delivery.dismissRestored(item.session,item.id);
  }
  $: unconfirmed = restoredHere.filter(item => item.stopped && !confirmed.has(item.id));
  $: for (const item of voiceMessages) {
    if (retainCleanSend(item.id, selected, experimentalMode, connected)) continue;
    if ((item.acknowledged && item.id !== selected) || ((item.acknowledged || item.error) && item.id === selected && confirmed.has(item.key))) discardVoice(item);
  }
  $: for (const item of preparing) {
    if (retainCleanSend(item.sessionId, selected, experimentalMode, connected)) continue;
    if (item.acknowledged && item.sessionId !== selected) delivery.discard(item.id);
    else if (item.sessionId === selected && confirmed.has(item.id)) delivery.confirm(selected,item.id);
  }
  $: failedIds = new Set(history.flatMap(item => item.kind === 'error' ? item.clientMessageIds ?? [] : []));
  $: historyQueueIds = new Set(history.map(item => item.queueId).filter(id => id != null));
  $: pending = splitQueue((clean || waitingForMode ? [] : queue).filter(item =>
    !item.callId && !accepted.has(item.clientMessageId) && !historyQueueIds.has(item.id)
  ), current?.status, failedIds, remote);
  $: pendingRows = deliveryRows(accepted, pending.inline, preparingHere.filter(item => !confirmed.has(item.id))).map(item => ({
    ...item, canRetry:!item.uncertain || (messageReceipts && item.protectedSend),
  }));
  $: pendingHere = pending.waiting.length + pendingRows.length;
  $: local = [
    ...voiceMessages.filter(item => item.id === selected && !item.speech),
    ...preparingHere.map(item => ({...item, kind:'preparing', key:item.id, canRetry:!item.uncertain || (messageReceipts && item.protectedSend)})),
  ];
  $: messages = waitingForMode ? [] : clean ? withAcceptance(
    cleanMessages(history, pendingApprovals, local, selected, rejectedApprovals, cleanTimeline, historyLoaded),
    acceptedRequest, connected) : sendOrder(selected, [
    ...groupedHistory,
    ...pending.reports,
    ...(agentPreview ? [{kind:'agent_preview', text:agentPreview, key:`${selected}:preview`}] : []),
    ...pendingRows,
    ...(showActivity && progressText && shouldShowActivity({sessionStatus:current?.status, live:groupedHistory.some(m => m.live), pendingCount:pendingHere}) ? [{kind:'activity', text:progressText, key:`${selected}:activity`}] : []),
  ], local, historyLoaded);
  $: retriesToCancel = clean ? cancellableRetries(queue, messages, current?.switchOffer) : [];
  $: if (cacheChat && historyLoaded && selected !== null) {
    try { localStorage.setItem('last-chat', JSON.stringify({replyHost:historyHost, selected, sessions, history:cacheHistory(history.slice(-30)).map(m => ({...m, images:m.images?.filter(image => !image.video || image.video.time === 0)})), hasMore:historyHasMore || history.length > 30})); } catch { localStorage.removeItem('last-chat'); }
  }
  $: current = sessions.find(s => s.id === selected);
  $: if (profileOpen && scheduleChatId != null && current?.id !== scheduleChatId) profileOpen = false;
  $: machineVisible = current && !current.secretary && !!current.folder;
  $: remote = current?.node_id != null;
  $: canAttach = !remote || (current.harness === 'codex' && !node?.parentNodeId);
  $: node = nodes.find(n => n.id === current?.node_id);
  $: machine = remote ? machineLabel(current.node_id, nodes, connected && nodesReady, revoked) : '';
  $: disablingVM = isVMDisabling(node);
  $: readOnly = remote && (!nodesReady || !node || disablingVM);
  $: lostAccess = remote && revoked.some(n => n.id === current.node_id);
  $: ready = connected && nodesReady && node?.online && node.harnesses.includes(current.harness);
  $: nodeImageLimit = ready ? node.maxImages ?? legacyNodePhotos : undefined;
  $: callSession = sessions.find(s => s.secretary);
  $: voiceProps = {
    delegated:sessions.find(s => s.id === delegated),
    realtime, connected:connected && !!callSession, openedAt:voiceOpenedAt,
    onstart:() => { startCall(); micPress(); },
    powerCheck:powerOpening ? () => powerMicrophoneAllowed(
      () => host.powerCallState(),
      () => powerOpening && voiceMode && connected && !document.hidden,
    ) : null,
    onlistening:() => { powerOpening = false; },
    onphoto:image => connection.request({type:'send', id:callSession.id, text:'Снимок с камеры', images:[image]}), oncamera:camera.set,
  };
  $: canProposeMemory = connected && !hostChanged && chatVisible && current?.secretary &&
    !sessionUnavailable && !readOnly && !voiceMode && !activeCall && !overlay;
  $: if (!canProposeMemory) memoryDraft = null;
  $: readingChat = chatVisible && (current.secretary || readSync);
  $: chatVisible = current && !profileOpen && !appsOpen && !downloadsOpen && !machineOpen && !editorOpen && (!voiceMode || callView === 'ball') &&
    !sheetOpen && !drawerOpen && !settingsOpen && !renameOpen && !limitsOpen && !notesOpen && !todoOpen;
  $: title = edits.get(selected)?.name || current?.name || (current?.secretary ? 'Secretary' : `Сессия #${selected}`);

  // Высота поля ввода и высота экранной клавиатуры (iOS не сжимает layout viewport, поэтому берём visualViewport).
  let composerHeight = 0, keyboard = 0, chatViewport;
  $: if (chatViewport) keyboard = keyboardInset({ viewport: window.visualViewport, container: chatViewport, activeElement: document.activeElement });
  onMount(() => {
    if (location.hash === "#machines") openProfile(true);
    if (resumed?.position) messageList?.restorePosition(resumed.position);
    const interaction = () => { lastInteraction = performance.now(); };
    const events = ['pointerdown', 'pointerup', 'keydown', 'input', 'scroll', 'wheel'];
    for (const name of events) document.addEventListener(name, interaction, {capture:true, passive:true});
    if (Capacitor.getPlatform() === 'android' && !overlay) {
      power = powerCall({
        state: () => host.powerCallState(),
        take: id => host.takePowerCall({id}),
        ready: () => powerReady && !document.hidden,
        open: openPowerCall,
      });
      window.addEventListener('secretary-power', power.check);
      window.addEventListener('secretary-power-cancel', cancelPowerLaunch);
      window.addEventListener('pagehide', cancelPowerLaunch);
    }
    connection.connect();
    window.addEventListener('pagehide', finishCall);
    window.addEventListener('pagehide', downloads.cancelAll);
    if (overlay) window.addEventListener('secretary-overlay-back', overlayBack);
    let shareListener;
    if (Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('Share')) {
      share.addListener('received', loadShared).then(listener => { shareListener = listener; loadShared(); });
    }
    const reconnect = () => {
      if (document.hidden) return cancelPowerLaunch();
      connection.connect();
      if (connected && !activeCall && navigator.onLine) connection.probe(() => !activeCall && !document.hidden);
      delivery.wake();
      restorePhone();
      power?.check();
      updates.check();
    };
    const updateTimer = setInterval(() => { if (document.visibilityState === 'visible') updates.check(); }, 5000);
    if (useSessionUrl) window.addEventListener('popstate', restoreSessionFromUrl);
    const protectPending = event => {
      if (downloads.busy() || voiceMessages.some(item => !item.speech && !item.acknowledged) || preparing.some(item => !item.acknowledged && !confirmed.has(item.id))) {
        event.preventDefault();
        event.returnValue = true;
      }
    };
    window.addEventListener('beforeunload', protectPending);
    window.addEventListener('online', reconnect);
    window.addEventListener('focus', delivery.wake);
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
    return () => {
      clearTimeout(acceptanceTimer);
      window.removeEventListener('focus', delivery.wake);
      showError();
      if (power) {
        power.invalidate();
        window.removeEventListener('secretary-power', power.check);
        window.removeEventListener('secretary-power-cancel', cancelPowerLaunch);
        window.removeEventListener('pagehide', cancelPowerLaunch);
      }
      window.removeEventListener('pagehide', downloads.cancelAll); downloads.cancelAll();
      window.removeEventListener('secretary-overlay-back', overlayBack); window.removeEventListener('pagehide', finishCall); finishCall(); shareListener?.remove(); clearInterval(updateTimer); replies.destroy(); for (const name of events) document.removeEventListener(name, interaction, true); historyLoader.reset(); updates.stop(); interruptFeedback.dispose(); clearTimeout(attemptTimer); geo.connect(null); android.destroy(); connection.stop(); window.removeEventListener('popstate', restoreSessionFromUrl); window.removeEventListener('beforeunload', protectPending); window.removeEventListener('online', reconnect); document.removeEventListener('visibilitychange', reconnect); window.removeEventListener('resize', update); document.removeEventListener('focusin', update); document.removeEventListener('focusout', update); vv?.removeEventListener('resize', update); vv?.removeEventListener('scroll', update); };
  });
</script>

<svelte:head><title>Secretary</title></svelte:head>

{#if voiceMode}
  {#key routeHost}
    <VoiceMode {routeHost} {...voiceProps} view={callView} onview={setCallView} onprofile={callProfile} onclose={endVoiceMode}
      resultNotice={toolResult?.notice} hasAction={!!(toolResult || chatAction || proposal || memoryCard)}>
      {#if memoryCard && !toolResult && !chatAction && !proposal}
        {#key memoryCard}<OwnerCard onopen={openShortcut} card={memoryCard} request={cmd=>connection.request(cmd)} close={()=>memoryCard=null}/>{/key}
      {/if}
      {#if toolResult}
        <section aria-label="Ответ инструмента" class="grid w-[min(86vw,350px)] min-w-0 gap-1 rounded-2xl bg-neutral-800 p-3 text-left text-sm text-white">
          <div class="flex items-center justify-between">
            <h2 class="font-medium">Ответ инструмента</h2>
            <button class="min-h-11 px-2 text-amber-200" onclick={() => toolResult = null}>Закрыть</button>
          </div>
          {#if toolResult.notice}<p role="status" class="text-amber-200">{toolResult.notice}</p>{/if}
          <pre class="max-h-[16dvh] touch-pan-y overflow-auto overscroll-contain select-text whitespace-pre-wrap [overflow-wrap:anywhere] text-xs">{toolResult.value}</pre>
        </section>
      {:else if chatAction}
        {#key chatAction.key}
          <VoiceChatAction action={chatAction} {sessions} onsend={sendChatAction} oncancel={cancelChatAction} />
        {/key}
      {:else if proposal}
        {#key proposal.token}
          <LiveProposal {proposal} ondecide={decideProposal} />
        {/key}
      {/if}
    </VoiceMode>
  {/key}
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
  {#await import('./components/ProfileScreen.svelte')}
    <p role="status" class="p-4 text-sm text-neutral-400">Открываем профиль…</p>
  {:then profile}
  <svelte:component this={profile.default} {desktopNode} {desktops} initialScreen={profileStart} scheduleChat={scheduleChatId == null ? null : current} agent={sessionsReceived ? current : null} initialAgent={profileAgent} {routeHost} {nodes} {nodesReady} {revoked} initialMachines={profileMachines} onthread={newThread}
    {realtime} {connected}
    callActive={voiceMode}
    initialPhone={profilePhone} {phone} {onphone}
    {showProgress} onchangeprogress={changeProgress}
    {knowledgeHost}
    request={(value, timeout) => connection.request(value, timeout)}
    {videoInterval}
    {voiceStatus}
    {assistantStatus}
    {sessions}
    {ownerName}
    {intermediateReports}
    onreportschange={enabled => command({type:'setIntermediateReports', enabled})}
    {fastMode}
    onfastchange={enabled => command({type:'setFastMode', enabled})}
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
  {:catch}
    <button class="btn" onclick={() => profileOpen = false}>Профиль недоступен · Назад</button>
  {/await}
{:else}
  <div class="flex h-dvh flex-col bg-neutral-950 text-neutral-200" style:padding-bottom="var(--voice-preview-bottom, 0px)">
    {#if overlay && !voiceMode}
      <button class="btn" onclick={endVoiceMode}>Закрыть окно</button>
      {#if recordingActive}<p role="status" class="px-3 py-1 text-center text-sm text-amber-200">Завершите запись сообщения перед закрытием.</p>
      {:else if pendingInput}<p role="status" class="px-3 py-1 text-center text-sm text-amber-200">Звонок завершён. Сохраните изменения перед закрытием.</p>{/if}
    {/if}
    <WorkingSheet bind:this={workingSheet} onvisibility={value => sheetOpen = value} {working} {sessions} onselect={openWorkingThread} />
    <TopBar unread={unreadTotal} secretary={current?.secretary} working={waitingForMode ? 0 : working.length} onworking={() => workingSheet.open()}
      {title}
      {machine}
      onschedules={current ? () => openProfile(false, null, 'schedules', current.id) : undefined}
      onmachine={machineVisible ? () => machineOpen = true : undefined}
      {ready}
      status={current?.status}
      {experimentalMode} {sessionsReceived}
      {connected} {reconnecting}
      onmenu={() => (drawerOpen = true)}
      oncall={sessions.some(s => s.secretary) ? openVoiceMode : null} calling={voiceMode}
      ontodo={() => todoOpen=true}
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
        {:else if remote && connected && nodesReady && disablingVM}
          <p class="mt-1 text-amber-300">Новые задания не запускаются. {node.vmError ? 'Повторите отключение в разделе «Машины».' : 'Ждём подтверждения отключения фоновой машины.'}</p>
        {:else if remote && connected && nodesReady && node.parentNodeId && node.vmState === 'error'}
          <p class="mt-1 text-amber-300">Повторите запуск фоновой машины в разделе «Машины».</p>
        {:else if remote && connected && nodesReady && !node.online}
          <p class="mt-1 text-amber-300">Задания запустятся автоматически, когда {node.name} подключится. До запуска их можно отменить.</p>
        {:else if remote && connected && nodesReady && !ready}
          <p class="mt-1 text-amber-300">{current.harness} недоступен. Задания в очереди запустятся автоматически, когда агент станет доступен.</p>
        {/if}
      </Modal>
    {/if}
    {#if todoOpen}
      <UserTodo {connection} {connected} revision={todoRevision} onclose={()=>todoOpen=false} />
    {/if}
    {#key historyHost}
    <Notes open={notesOpen} sessionId={selected} secretary={!!current?.secretary} {connection} {connected} onbusy={busy => notesBusy = busy} revision={notesRevision} oncount={count => notesCount = count} onclose={() => (notesOpen = false)} />
    {/key}
    <Modal open={renameOpen} title="Переименовать чат" onclose={() => (renameOpen = false)}>
      <form class="flex flex-col gap-4" onsubmit={e => { e.preventDefault(); rename(); }}>
        <label class="flex flex-col gap-2 text-sm">Название чата
          <input class="field" bind:value={newName} maxlength="100" required />
        </label>
        <div class="flex justify-end gap-2">
          <button type="button" class="btn-ghost" onclick={() => (renameOpen = false)}>Отмена</button>
          <button class="btn" disabled={!connected || !sessionsReceived || edits.has(selected) || !newName.trim()}>Сохранить</button>
        </div>
      </form>
    </Modal>

    <Modal open={settingsOpen} title={current?.secretary ? 'Secretary Agent' : 'Настройки чата'} onclose={() => (settingsOpen = false)}>
      {#if (current?.secretary || androidPlugin) && !voiceMode}
        <button class="mb-4 w-full rounded-xl bg-neutral-900 p-4 text-left font-semibold" onclick={() => { settingsOpen = false; openPhone(); }}>Управление телефоном →</button>
      {/if}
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

    {#if phone.trusted || phone.remembered}
      <div class="flex items-center justify-between bg-neutral-900 px-3 text-sm">
        <button class="min-h-11 text-teal-300" onclick={openPhone}>{phone.trusted ? phone.remote ? 'Телефон · доступ с ПК' : 'Телефон подключён' : 'Телефон · связь приостановлена'}</button>
        <button class="min-h-11 px-3 text-red-300" onclick={() => onphone('off')}>Стоп</button>
      </div>
    {/if}
    {#if androidStatus && androidStatus !== 'Телефон подключён'}
      <button class="px-4 py-2 text-sm" onclick={() => androidStatus = ''}>{androidStatus} ×</button>
    {/if}
    {#if edits.get(selected)?.type === 'rename'}
      <p role="status" class="text-center text-xs text-neutral-400">Сохраняем название…</p>
    {/if}
    {#if sessionUnavailable || error}
      <p role="alert" class="border-b border-neutral-900 px-4 py-2 text-center text-sm text-red-400">{error || 'Сессия недоступна'}</p>
    {/if}

    {#if unconfirmed.length}
      <div class="mx-auto flex w-full max-w-3xl items-center gap-2 px-4 py-2 text-sm text-amber-200">
        <p role="status" class="flex-1">После перезагрузки не удалось подтвердить приём {unconfirmed.length === 1 ? 'сообщения' : 'сообщений (' + unconfirmed.length + ')'}. Автоповтора не будет. Проверьте историю.</p>
        <button class="btn-ghost max-w-32" onclick={() => unconfirmed.forEach(item => delivery.dismissRestored(item.session,item.id))}>Прекратить проверку</button>
      </div>
    {/if}
    {#if !clean && connected && historyHost && current?.secretary}
      {#key historyHost}
        <div class="max-h-[40dvh] overflow-y-auto px-3"><GeoCards /></div>
      {/key}
    {/if}
    {#if failures.length}
      <FailureStatus {failures} {messages} ondismiss={dismissFailures} />
    {/if}
    <div bind:this={chatViewport} class="relative flex min-h-0 flex-1 flex-col">
      {#key historyVersion}
        <MessageList onmemory={canProposeMemory && !chatCard?.token ? proposeMemory : null} {loadDiagnostics} {switchLocks} onswitchsettings={id => openProfile(false, id)} onswitchdecision={decideSwitch} sessionId={selected} onsendQueued={remote && !ready ? null : sendQueued} bind:this={messageList} {reportState} {replyTarget} onlocated={() => replyTarget = null} onseen={readingChat ? replies.seen : null}
          loadTranscript={callId => connection.request({type:'callTranscript', id:selected, callId}, 15000)} {scrollRequest} ondecide={decideApproval} {messages} {clean} sessions={waitingForMode ? [] : sessions} historyLoaded={historyLoaded && !waitingForMode} {historyLoading} {connected} historyHasMore={!waitingForMode && historyHasMore} {historyLoadingOlder} onloadOlder={() => historyLoader.older()} bottomInset={composerHeight + keyboard} onselect={select} onrestorePreparing={restorePreparing} onretryPreparing={retryPreparing} ondiscardPreparing={delivery.discard} restoreDisabled={!!message.trim() || !!images.length} onretryVoice={sendVoice} oncancelVoice={discardVoice} />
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
          {#each retriesToCancel as id (id)}
            <div class="mx-auto flex max-w-3xl items-center justify-end gap-2 px-4 text-xs text-red-300">
              <span role="alert">{queueErrors.has(id) ? 'Не удалось отменить повтор.' : 'Сбой доставки.'}</span>
              <button class="min-h-11 px-2 text-neutral-200" disabled={!connected}
                onclick={() => queueCommand('cancelQueued', id)}>Отменить повтор</button>
            </div>
          {/each}
          {#if !clean && !waitingForMode && pending.waiting.length}
            {#key selected}
              <QueuePanel offer={current?.switchOffer} {queueErrors} items={pending.waiting} canCancel={remote && nodesReady && !!node} offline={remote && !ready} oncancelQueued={id => command({type:'cancelQueued', id:selected, messageId:id})} {connected} {keyboard} onsendQueued={sendQueued} />
            {/key}
          {/if}
          {#if memoryDraft}
            {#key memoryDraft}
              <MemoryDraft pendingCard={!!chatCard} initial={memoryDraft.text} request={cmd => connection.request(cmd, 15000)}
                preview={previewMemory(memoryDraft, chatCard)} close={() => memoryDraft = null} />
            {/key}
          {:else if chatCard && current?.secretary && (!clean || chatCard.type === 'ownerMemory')}
            {#key chatCard}
              <OwnerCard bind:this={chatOwnerCard}
                onopen={openShortcut} card={chatCard} request={cmd => connection.request(cmd, 15000)}
                close={() => { rememberCard(null); chatCard = null; }} calling={voiceMode} onclarify={canProposeMemory ? proposeMemory : null} />
            {/key}
          {/if}
          {#if connected && phone.host && offerMenu(message.trim(), phone, phone.busy || recordingActive)}
            <button class="min-h-11 w-full rounded-xl bg-teal-400/10 px-3 text-sm text-teal-200" onclick={openPhone}>Открыть Rostic’s на телефоне после подтверждения →</button>
          {/if}
          <Composer secretary={current?.secretary} oneditor={open => editorOpen = open} bind:recordingActive {remote} {nodeImageLimit} {canAttach} {chatVisible} calling={voiceMode} loadReferences={(id, query) => connection.request({type:'references', id, query}).then(result => result.references)} sessionHarness={current?.harness} sessionFolder={current?.folder} loadCommands={id => connection.request({type:'slashCommands', id}).then(result => result.commands)} bind:this={composer} {videoInterval} bind:value={message} bind:images disabled={selected === null || readOnly} interruptTarget={current?.interruptTarget} stopDisabled={!connected || !current?.interruptTarget || !!interruptStates[selected]?.pending} running={current?.status === 'running'} sessionId={selected} oninput={scheduleDraft} onblur={drafts.blur} onsubmit={submit} oninterrupt={interrupt} onvoice={sendVoice} onvideo={video => submit(false, video)} />
          {/if}
        </div>
      </div>
    </div>


    {#key routeHost}
      <SessionDrawer {unread} {sessionHref} {nodes} open={drawerOpen} sessions={displaySessions} {selected} connected={connected && sessionsReceived} {drawerError} saving={edits.size > 0} {ownerName} onhide={s => setHidden(s, true)} onrestore={s => setHidden(s, false)} onselect={select} onclose={() => (drawerOpen = false)} onprofile={() => openProfile()} onmachines={() => openProfile(true)} {revoked} onlimits={openLimits} onapps={() => { drawerOpen = false; appsOpen = true; }} ondownloads={() => { drawerOpen = false; downloadsOpen = true; }} />
    {/key}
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

{#if artifactId && connected && historyHost && !hostChanged}
  {#key artifactId}
    <ArtifactDialog host={historyHost} id={artifactId} revision={artifactRevision} close={()=>showArtifact(null)} />
  {/key}
{/if}
