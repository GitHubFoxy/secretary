import {hostSources} from './social/sources.js';
import {ProtocolDevices,realGrantFile} from './protocol-devices';
import {DeviceActions} from './device-actions';
import { knowledgeAccess } from './knowledge';
import {reconcileAssignments} from './assignment-watch';
import { prepareFolder } from './new-folder';
import {memoryRequest} from './owner-memory';
import { geoResponse } from './geo';
import { VoiceProviders } from './voice-providers';
import { homedir } from 'node:os';
import { realpathSync } from 'node:fs';
import {clientNotice, noticeHistory, receiptFields, recordNotice, replyStates, seenTime} from './notification-log';
import { subscriptions } from './subscriptions';
import { artifactResponse } from './artifacts';
import { phoneCommand } from './android-command.js';
import { AndroidActions } from './android';
import './voice-env';
import { LiveChat } from './live-chat';
import { LiveTasks } from './live-tasks';
import { androidUpdate } from './android-update';
import { moviePickerApi, moviePickerShell } from './movie-picker';
import { agentView } from './observability';
import { cameraRequests } from './camera';
import { AppNotFound, listApps, servePreview, setAppPinned } from './preview';
import { Realtime } from './realtime';
import { VoiceCalls } from './calls';
import { openAuth, sessionCookie } from './auth';
import { hermesImport } from './hermes-import';
import { OwnerError, ownerName, saveInstructions, saveOwnerName } from './owner';
import { publishUnread, catchUp, replyHello, unreadCounts } from './replies';
import { agentCommands, agentSkills } from './agent-skills';
import { findFiles } from './references';
import { sessionFeed } from './session-feed';
import { receivedMessage } from './message-receipts';
import { validatePage, cleanMessage, chatPage, chatMessage, journalStart, hasCallTurns, isCallTurn } from './chat';
import { adapters } from './adapters';
import { codexRateLimits, consumeCodexReset } from './codex';
import { selectHarnesses, type Harness } from './harnesses';
import { fastEnabled } from './fast-setting';
import { port, secretaryFolder, webDir } from './config';
import { fileResponse, saveFile } from './files';
import { migrateDatabase, openDatabase } from './database';
import { eventTime } from './event-archive';
import { VoiceTools } from './voice-tools';
import { createDispatcher, serveMcp } from './mcp';
import { Memory, memorySettings } from './memory';
import { skillSettings } from './skills';
import { ExternalMcp } from './external-mcp';
import { draftState, saveDraft } from './drafts';
import { SECRETARY_ID } from './session-id';
import { NodeImagesRejected } from './session';
import { todoAccess } from './todos';
import { listNotes, listAllNotes, deleteNote } from './notes';
import { checkReasoning, modelDetails } from './models';
import { opencodeLimits } from './opencode-limits';
import { orcarouterLimits } from './orcarouter-limits';
import { ensurePersona, instructionsFile, setSpecialistModel, specialistModel, secretaryPrompt, SPECIALIST_PROMPT, type Role } from './persona';
import { Nodes } from './nodes';
import { Sessions } from './sessions';
import { Speech, warmSpeech, ttsOptions, ttsEngine, setTtsEngine, setTtsVoice } from './speech';
import { StreamAsr, transcribe, voiceOptions, voiceModel, setVoiceModel } from './voice';
import { hasSmartTurn, turnComplete } from './smart-turn';

const auth = openAuth(secretaryFolder);
const android = new AndroidActions();
const camera = cameraRequests(secretaryFolder);
const memory = new Memory(secretaryFolder);
const externalMcp = new ExternalMcp(secretaryFolder);
const videoIntervalFile = `${secretaryFolder}/video-interval`;
ensurePersona(secretaryFolder);

const databasePath = `${secretaryFolder}/secretary.sqlite`;
migrateDatabase('secretary.sqlite', databasePath);
const db = openDatabase(databasePath);
const publish = (message: object) => {
  const event=message as {type?:string; cursor:number; sessionId:number};
  const payload=event.type==='replySeen' ? {...event,id:event.sessionId,seenAt:seenTime(db,event.cursor)} : message;
  for (const send of pairedPeers.keys()) send(payload);
};
const todo = todoAccess(db, () => publish({type:'todosChanged'}));
const calls = new VoiceCalls(db, publish, camera.remove);
const pendingApprovals = () => sessions.approvals.secrets.listPending().map(item => ({...item, kind:'secret'}));
let speechTarget: ((message: object) => void) | undefined;
let speechOwner: ((message: object) => void) | undefined;
let speechEventSeen = false;
const speech = new Speech(message => speechTarget?.(message));
function stopSpeech() { speech.stop(); speechTarget?.({type:'speech_cancel'}); speechTarget = undefined; speechOwner = undefined; }
const feed = sessionFeed();
const publishSessions = () => feed.publish(sessions.list());
// Hosted: SECRETARY_HARNESSES=opencode оставляет только перечисленные (через запятую), по умолчанию — все.
const enabled = new Set(selectHarnesses());
const turns = Object.fromEntries(Object.entries(adapters).filter(([name]) => enabled.has(name as Harness)));
const nodesEvent = () => ({type:'nodes', nodes:sessions.nodes, revoked:nodes.revoked()});
const nodes = new Nodes(db, connectedId => {
  publish(nodesEvent());
  if (connectedId) sessions.resumePending(connectedId);
});
const pairedPeers=new Map<Client,string>();
function paired(peer:object) {
  const identity=pairedPeers.get(peer as Client);
  return !!identity && auth.active(identity);
}
const sessions = new Sessions(db, {
  devices:process.env.SECRETARY_FAST_REAL==='1'
    ? new DeviceActions(new ProtocolDevices(realGrantFile(homedir(),process.env),nodes)) : undefined,
  deviceAccess:paired,
  prepareLocalFolder: prepareFolder,
  textRoot: realpathSync(secretaryFolder) + "/learned-text",
  subscriptions: subscriptions([...enabled]),
  nodes,
  turns,
  checkModel: checkReasoning,
  onChange: publishSessions, publish,
  // The browser gets chat messages, the queue and interrupt results; other raw events stay in SQLite.
  onEvent(session, event, cursor, queuedAt) {
    if (event.type === 'html_document') publish({type:'artifact_changed',id:event.id});
    if (event.type === 'status') realtime.progress(session.id,event.status);
    if (event.type === 'secret_request' || event.type === 'secret_result') publish({type:'approvals', approvals:pendingApprovals()});
    if (event.type === 'secretary_reply' && cursor === undefined) return publishUnread(db, event, publish, queuedAt);
    if (event.type === 'speech_start') {
      stopSpeech();
      speechTarget = event.speechTarget;
      speechOwner = event.speechTarget.owner ?? event.speechTarget;
      speechEventSeen = false;
      speech.start(event.localOnly===true, event.speechTarget.signal);
      speechTarget?.({type:'speech_start'});
      return;
    }
    if (event.type === 'speech_event') { if (!speechEventSeen) { speechEventSeen = true; speechTarget?.({type:'speech_event'}); } speech.event(event.event); return; }
    if (event.type === 'speech_end') { speech.end(event.interrupted); return; }
    const time = cursor === undefined ? '' : eventTime(db, cursor) ?? '';
    const clean = session.id === SECRETARY_ID && sessions.experimentalMode;
    if (clean && event.type === 'agent_preview') return;
    if (clean && event.type === 'queue') return publish({type:'queue',sessionId:session.id,items:session.queue.list(true)});
    const raw = chatMessage(event, time, session.id, db);
    const message = clean ? cleanMessage(db, event, raw, cursor) : raw;
    if (!clean && cursor !== undefined && (message?.kind === 'step' || message?.kind === 'error')) {
      message.journalSince = journalStart(db, session.id, cursor, session.runningSince);
    }
    if (event.callId && event.type === 'agent_preview') return;
    if (message && isCallTurn(event, message)) {
      if ((message.kind === 'user' || message.kind === 'agent') && hasCallTurns(db, session.id, event.callId)) publish({type:'callChanged', sessionId:session.id, callId:event.callId});
      return;
    }
    if (message) publish({ type: 'message', sessionId: session.id, message: {...message, ...receiptFields(db,cursor,message.kind), cursor, callId:event.callId} });
    else if (event.type === 'draftChanged' || event.type === 'queue' || (cursor === undefined && event.type === 'agent_preview') || event.type === 'interrupt_result') publish({ ...event, sessionId: session.id });
  },
});

// Browsers send Origin; a foreign one is rejected. Requests without Origin (curl) pass.
function sameOrigin(request: Request, url: URL) {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  try { return new URL(origin).host === url.host; } catch { return false; }
}

// The browser adapter. Every command gets exactly one answer with its requestId: `reply` with the result or `error`.
type Client = (message: object) => void;
const recognition = new WeakMap<Client, {callId:string; asr:StreamAsr}>();
function stopRecognition(send: Client) {
  recognition.get(send)?.asr.stop();
  recognition.delete(send);
}
const liveTasks = new LiveTasks(sessions, db);
const liveChat = new LiveChat(sessions, db);
const voiceAccount = new VoiceProviders(homedir() + '/.config/secretary', () => calls.busy, fetch, secretaryFolder);
const realtime = new Realtime(calls, event => sessions.get(SECRETARY_ID).emit(event), undefined, undefined, liveTasks, liveChat, voiceAccount.cascade, (owner,display,callId)=>new VoiceTools(db,liveChat,createDispatcher(sessions,{
  android, device:owner, cameraFrame:()=>camera.request(owner),
}),display,callId),voiceAccount,undefined,sessions);
const connections=new WeakMap<Client,string>();
function requireReplyHost(cmd:any) {
  if (cmd.replyHost!==replyHello(db).replyHost) throw Error('Другой Host');
}
// A tab can turn its own ordinary draft into a private command by adding a suffix.
const ownerDrafts=new WeakMap<Client,{draftId:string;revision:number}>();
function ownerKnowledge(cmd:any) {
  requireReplyHost(cmd);
  return db.transaction(()=>knowledgeAccess(sessions,cmd))();
}
const commands: Record<string, (cmd: any, send: (message: object) => void) => unknown> = {
  enableVM: cmd => nodes.configureVM(cmd.nodeId,true),
  disableVM: cmd => nodes.configureVM(cmd.nodeId,false),
  macPermissions: (cmd,send) => nodes.macPermissions(cmd.nodeId, cmd.session, cmd.action, send, cmd.requestId),
  cancelMacPermissions: (cmd,send) => {
    if (typeof cmd.target==='string') nodes.cancelPermissions(send,cmd.target);
  },
  knowledgeList: ownerKnowledge,
  knowledgeGrant: ownerKnowledge,
  knowledgeRevoke: ownerKnowledge,
  pairNode: cmd => nodes.issue(cmd.name),
  revokeNode: cmd => { nodes.revoke(cmd.nodeId); },
  replyWatermark: () => replyHello(db),
  replies: (cmd,send) => catchUp(db, cmd.after,connections.get(send)!),
  replyStates: cmd => {requireReplyHost(cmd); return replyStates(db,cmd.cursors);},
  notificationDiagnostic: (cmd,send) => {requireReplyHost(cmd); clientNotice(db,cmd,connections.get(send)!);},
  notificationDiagnostics: cmd => {requireReplyHost(cmd); return noticeHistory(db,cmd);},
  replySeen: async (cmd,send) => {
    if (cmd.sessionId !== undefined && cmd.replyHost === undefined) throw new Error('Не указан replyHost');
    const committed = await sessions.replySeen(cmd.cursor, cmd.sessionId, cmd.replyHost);
    if (!committed) throw new Error('Ответ не сохранён');
    recordNotice(db,cmd.cursor,'seen','host',connections.get(send));
    return {seenAt:seenTime(db,cmd.cursor)};
  },
  hermesImport: cmd => hermesImport(db, cmd),
  reviewSkills: cmd => sessions.facts.reviewSkills(cmd.id),
  reviewSkillDecision: cmd => sessions.facts.reviewDecision(cmd),
  textSkills: cmd => sessions.facts.textSkills(cmd.id),
  textSkillRollback: cmd => sessions.facts.rollbackText(cmd),
  facts: cmd => sessions.facts.view(cmd.id),
  procedureDecision: cmd => sessions.facts.procedure(cmd),
  autoSkillDecision: cmd => sessions.facts.decide(cmd),
  factJoin: cmd => sessions.facts.join(cmd),
  ownerMemoryPreview: (cmd,send) => ({card:{type:'ownerMemory',...sessions.facts.ownerMemory.selected(send,cmd.text)}}),
  memoryRestore: (cmd,send) => ({card:sessions.facts.ownerMemory.restore(send,connections.get(send)!,cmd.token)}),
  memoryDecision: (cmd,send) => sessions.facts.ownerMemory.decide(send,cmd.token,cmd.confirm,memory),
  factSave: cmd => sessions.facts.save(cmd, memory),
  factForget: cmd => sessions.facts.forget(cmd),
  schedules: () => ({ schedules: sessions.schedules.list(sessions.list().map(s => s.id)), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
  switchSources: () => sessions.switchSources(),
  switchSettings: cmd => sessions.switchSettings(cmd.sourceId),
  saveSwitchSettings: cmd => sessions.saveSwitchSettings(cmd.sourceId,cmd.settings,cmd.revision),
  switchDecision: cmd => sessions.switchDecision(cmd),
  setIntermediateReports: cmd => sessions.setIntermediateReports(cmd.enabled),
  setFastMode: cmd => sessions.setFastMode(cmd.enabled),
  setExperimentalMode: cmd => sessions.setExperimentalMode(cmd.enabled),
  mcpList: () => ({ servers: externalMcp.list() }),
  mcpSave: cmd => { externalMcp.save(cmd.servers); },
  androidState: (cmd, send) => android.state(send, cmd),
  androidTrustedStatus: (_,send) => android.trustedStatus(send),
  androidCheck: (cmd, send) => android.check(send, cmd.id),
  androidRun: (cmd, send) => android.run(cmd.args, send),
  androidReply: ({type, requestId, id, status, ...data}, send) => android.reply(send, id, status, data),
  cameraState: (cmd, send) => { camera.set(send, cmd.enabled === true); },
  cameraReply: (cmd, send) => camera.reply(send, cmd.id, cmd.image, cmd.error),
  compact: cmd => sessions.get(cmd.id).compact(),
  references: async cmd => {
    const session = sessions.getLocal(cmd.id);
    const query = cmd.query;
    const files = await findFiles(session.info.folder, query);
    const agents = sessions.list().filter(s => !s.internal && s.id !== session.id && `${s.name || ''} #${s.id}`.toLocaleLowerCase().includes(query.toLocaleLowerCase())).slice(0, 30);
    return { references: [...agents.map(s => ({label:`@${s.name || 'Session'} (#${s.id})`, value:`@${s.name || 'Session'} (#${s.id})`})), ...files.map(path => ({label:path, value:path}))] };
  },
  agentSkills: cmd => agentSkills(sessions, cmd.id),
  slashCommands: cmd => agentCommands(sessions, cmd.id),
  skillApprove: cmd => sessions.approvals.skills.approve(cmd.skillId),
  skillReject: cmd => sessions.approvals.skills.reject(cmd.skillId),
  secretApprove: cmd => sessions.approvals.secrets.approve(cmd.sudoId, cmd.password),
  secretReject: cmd => sessions.approvals.secrets.reject(cmd.sudoId),
  sudoApprove: cmd => sessions.approvals.sudo.approve(cmd.sudoId, cmd.password),
  sudoReject: cmd => sessions.approvals.sudo.reject(cmd.sudoId),
  draft: cmd => draftState(db, sessions.get(cmd.id).id),
  draftSave: (cmd,send) => {
    const session = sessions.get(cmd.id);
    if (typeof cmd.from !== 'string') throw new Error('Некорректный id вкладки');
    // A personal command must never be mirrored as a draft to other tabs.
    if(session.id===SECRETARY_ID && typeof cmd.text==='string' && memoryRequest(cmd.text)) {
      if(cmd.previousDraft) {
        const {draftId,revision}=draftState(db,session.id);
        if(draftId===cmd.previousDraft.draftId && revision===cmd.previousDraft.revision)
          ownerDrafts.set(send,{draftId,revision});
      }
      return {localOnly:true};
    }
    const state = saveDraft(db, session.id, cmd.text, cmd.draftId, cmd.retryRevision);
    if(session.id===SECRETARY_ID && !('unchanged' in state))
      ownerDrafts.set(send,{draftId:state.draftId,revision:state.revision});
    if (!('unchanged' in state)) publish({type:'draftChanged', sessionId:session.id, ...state, from:cmd.from});
    return state;
  },
  todo: cmd => todo.run(cmd),
  todoGrant: () => todo.grant(),
  notes: cmd => {
    const {id} = sessions.get(cmd.id);
    if (cmd.countOnly === true) return id === SECRETARY_ID
      ? db.query('SELECT count(*) AS count FROM notes').get()
      : db.query('SELECT count(*) AS count FROM notes WHERE session_id=?').get(id);
    return {notes:id === SECRETARY_ID ? listAllNotes(db) : listNotes(db, id)};
  },
  noteSave: cmd => { const session = sessions.get(cmd.id); sessions.saveNote(session.id, cmd.noteId, cmd.text, cmd.title); },
  noteDelete: cmd => { const session = sessions.get(cmd.id); deleteNote(db, session.id, cmd.noteId); publish({type:'notesChanged', sessionId:session.id}); },
  messageReceipt: (cmd, send) => {
    requireReplyHost(cmd);
    const identity = pairedPeers.get(send);
    if (!identity || !auth.active(identity) || auth.uploadScope(identity) !== cmd.uploadScope)
      throw new Error('Нет доступа к квитанции');
    const session = sessions.get(cmd.id);
    session.requireAccess();
    const id = cmd.clientMessageId;
    if (typeof id !== 'string' || !id || id.length > 128) throw new Error('Неверный ID сообщения');
    return {received:receivedMessage(db,session.id,id)};
  },
  read: (cmd, send) => {
    const session = sessions.get(cmd.id);
    const clean = session.id === SECRETARY_ID && sessions.experimentalMode;
    if (!clean && !cmd.before && session.preview) send({type:'agent_preview', sessionId:session.id, text:session.preview});
    if (cmd.deltas === 1) feed.enable(send);
    const before = Number.isSafeInteger(cmd.before) && cmd.before > 0 ? cmd.before : undefined;
    const page = chatPage(db, session.id, before, cmd.refreshCalls, clean, cmd.refreshUncertain, !before && cmd.deltas === 1 ? 30 : 20);
    for (const m of page.messages) Object.assign(m,receiptFields(db,m.cursor,m.kind));
    return {...validatePage(page, cmd.pageVersion, cmd.deltas === 1 ? session.id : undefined), queue:session.queue.list(clean)};
  },
  streamAsr: (cmd, send) => {
    calls.requireActive(cmd, send);
    let stream = recognition.get(send);
    if (!stream) {
      stream = {callId:cmd.callId, asr:new StreamAsr()};
      recognition.set(send, stream);
    }
    return stream.asr.handle(cmd);
  },
  voiceAccount: cmd => voiceAccount.command(cmd),
  cascadeCatalog: async cmd => {
    if (cmd.id !== SECRETARY_ID) throw Error('Облачный звонок недоступен');
    await voiceAccount.pag.refresh();
    return realtime.catalog(cmd);
  },
  cascadePreview: (cmd, send) => realtime.preview(cmd,send),
  realtimeModels: cmd => realtime.models(cmd),
  realtimeStart: (cmd, send) => realtime.start(cmd, send),
  realtimeDecision: (cmd, send) => realtime.stream(cmd, send).decision(cmd),
  realtimeAudio: (cmd, send) => realtime.stream(cmd, send).audio(cmd.audio, cmd.turnId),
  realtimeDiscard: (cmd, send) => {
    const stream = realtime.stream(cmd, send);
    if (!('discardInput' in stream)) throw new Error('Сброс доступен только в Cascade');
    stream.discardInput(cmd.turnId);
  },
  realtimeCommit: (cmd, send) => realtime.stream(cmd, send).commit(cmd.turnId),
  realtimePlayed: (cmd, send) => realtime.stream(cmd, send).played(cmd.turnId),
  realtimeCancel: (cmd, send) => realtime.stream(cmd, send).cancel(cmd.playedMs, cmd.turnId),
  realtimeStop: (cmd, send) => realtime.stream(cmd, send).close(),
  callStart: (cmd, send) => { calls.start(cmd, send);
    if (recognition.get(send)?.callId !== cmd.callId) stopRecognition(send);
    realtime.close(send, cmd.callId); },
  callDelegate: (cmd, send) => {
    calls.requireActive(cmd, send);
    if (typeof cmd.key !== 'string' || !/^[a-f0-9-]{36}$/.test(cmd.key) || typeof cmd.text !== 'string' || cmd.text.length > 4000)
      throw new Error('Проверьте поручение');
    return liveTasks.run('start', 0, cmd.text.trim(), 'confirmed:' + cmd.key);
  },
  callEnd: (cmd, send) => { calls.end(cmd, send); stopRecognition(send); realtime.close(send); },
  callReceipt: cmd => calls.receipt(cmd),
  callTranscript: cmd => calls.transcript(cmd),
  send: (cmd, send) => {
    if (cmd.files?.length || cmd.receiptScope) {
      const identity = pairedPeers.get(send);
      const scope = identity && auth.active(identity) && auth.uploadScope(identity);
      if (!scope || (cmd.receiptScope && cmd.receiptScope !== scope) || (cmd.uploadScope && cmd.uploadScope !== scope))
        throw new Error('Доступ к отправке отозван');
    }
    if (phoneCommand(cmd.text)) throw Error('Обновите интерфейс Secretary и откройте «Управление телефоном» в профиле');
    if (cmd.callId !== undefined && cmd.voice !== true) throw new Error('Для звонка требуется voice:true');
    const target = typeof cmd.voiceTimingId === 'string' && cmd.voiceTimingId.length <= 64
      ? Object.assign((message: object) => send({...message, voiceTimingId:cmd.voiceTimingId}), {owner:send}) : send;
    const speech = cmd.callId !== undefined ? calls.target(cmd, send, target) : cmd.voice === true ? target : undefined;
    let draftId=cmd.draftId;
    const own=ownerDrafts.get(send);
    if(own && draftId && cmd.id===SECRETARY_ID && typeof cmd.text==='string' && memoryRequest(cmd.text)) {
      const current=draftState(db,SECRETARY_ID);
      if(current.draftId===own.draftId && current.revision===own.revision && cmd.text.startsWith(current.text.trim()))
        draftId=current.draftId;
    }
    sessions.get(cmd.id).send(cmd.text, cmd.images, { immediate: cmd.immediate === true, voice: cmd.voice === true, speechTarget: speech, inputFiles: cmd.files, clientMessageId: cmd.clientMessageId, callId: cmd.callId, ownerInput: {draftId, steer:cmd.mode === undefined ? undefined : cmd.mode === 'steer',idempotent:!!cmd.receiptScope,peer:send,androidRegistration:cmd.androidRegistration} });
  },
  voiceTiming: cmd => {
    const keys = ['listening', 'end', 'recognized', 'event', 'audio'];
    if (!cmd.values || keys.some(key => cmd.values[key] !== null && (!Number.isFinite(cmd.values[key]) || cmd.values[key] < 0))) throw new Error('Некорректный замер Voice Call');
    console.log('Voice Call ms', JSON.stringify(Object.fromEntries(keys.map(key => [key, cmd.values[key]]))));
  },
  cancelQueued: cmd => { sessions.get(cmd.id).cancelQueued(cmd.messageId); },
  sendQueued: cmd => { sessions.get(cmd.id).sendQueued(cmd.messageId); },
  speechWarm: async (_, send) => { if (speechOwner === send) stopSpeech(); warmSpeech(); return {smartTurn:await hasSmartTurn()}; },
  speechStop: (_, send) => { if (speechOwner === send) stopSpeech(); },
  stop: cmd => { if (!sessions.get(cmd.id).info.group_lead) stopSpeech(); sessions.stop(cmd.id); },
  interrupt: cmd => {
    if (typeof cmd.interruptTarget !== 'string') throw Error('Обновите страницу для остановки текущего хода.');
    const accepted = sessions.get(cmd.id).interrupt(cmd.requestId, cmd.interruptTarget);
    if (accepted) stopSpeech();
    return {accepted};
  },
  rename: (cmd, send) => {
    sessions.get(cmd.id).setName(cmd.name);
    feed.publish(sessions.list(), {send, requestId:cmd.requestId});
  },
  ping: () => ({}),
  refreshSessions: (_, send) => { feed.full(send, sessions.list()); },
  visibility: (cmd, send) => {
    sessions.get(cmd.id).setHidden(cmd.hidden);
    feed.publish(sessions.list(), {send, requestId:cmd.requestId});
  },
  delete: cmd => { sessions.delete(cmd.id); },
  create: async cmd => ({ id: (await sessions.create({ harness: cmd.harness, model: cmd.model, reasoning: cmd.reasoning ?? null, folder: cmd.folder, nodeId: cmd.nodeId })).id }),
  settings: cmd => sessions.configure(cmd.id, { harness: cmd.harness, model: cmd.model, reasoning: cmd.reasoning ?? null }),
};

const server = Bun.serve({
  port, hostname: '127.0.0.1',
  async fetch(request, server) {
    const response = await handleRequest(request, server);
    if (response) {
      if (!response.headers.has('Content-Security-Policy')) response.headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'");
      if (!response.headers.has('X-Frame-Options')) response.headers.set('X-Frame-Options', 'DENY');
      response.headers.set('Referrer-Policy', 'no-referrer');
      response.headers.set('X-Content-Type-Options', 'nosniff');
    }
    return response;
  },
  websocket: {
    maxPayloadLength: 30 * 1024 * 1024,
    open(socket) {
      if (socket.data?.nodeId) return nodes.connect(socket.data.nodeId, socket);
      const {device, identity, failureProfile}=socket.data;
      socket.data = (message: object) => {
        if (socket.readyState !== 1) return;
        if (!paired(socket.data as Client)) return socket.close(1008);
        // A dropped frame breaks the revision chain. A new socket starts with a full snapshot.
        if (socket.send(JSON.stringify(message)) === 0) socket.close(1013, 'resync');
      };
      connections.set(socket.data as Client,device);
      pairedPeers.set(socket.data as Client,identity);
      (socket.data as Client)(nodesEvent());
      const hello = replyHello(db);
      const androidTrustScope = android.connect(socket.data as Client,hello.replyHost,identity);
      (socket.data as Client)({type:'hello', androidTrustScope, androidTurnRevocation:true, desktopNode:1, failureProfile, androidControl:3, androidScreenshot:true, androidAllApps:true, receiptLookup:1, idempotentChat:1, uploadScope:auth.uploadScope(identity), draftVersions:1, messageReceipts:1, optimisticMessages:1, agentPreview:1, knowledgeAccess:true, fastMode:fastEnabled(db), experimentalMode:sessions.experimentalMode, intermediateReports:sessions.intermediateReports, readSync:true, replyStates:true, notificationDiagnostics:1, ...hello});
      (socket.data as Client)(unreadCounts(db));
      feed.full(socket.data as Client, sessions.list());
      (socket.data as Client)({ type:'approvals', approvals:pendingApprovals() });
    },
    close(socket) {
      if (socket.data?.nodeId) return nodes.disconnect(socket.data.nodeId, socket);
      const send = socket.data as (message: object) => void;
      sessions.facts.ownerMemory.disconnect(send,connections.get(send)!);
      nodes.cancelPermissions(send);
      feed.close(send);
      pairedPeers.delete(send);
      android.remove(send);
      camera.remove(send);
      stopRecognition(send);
      realtime.close(send);
      calls.close(send);
      sessions.get(SECRETARY_ID).cancelDevices(send);
    },
    async message(socket, message) {
      if (socket.data?.nodeId) return nodes.receive(socket.data.nodeId, socket, message);
      if (!paired(socket.data as Client)) {
        socket.close(1008);
        return;
      }
      let cmd: any;
      try {
        cmd = JSON.parse(String(message));
        const command = commands[cmd.type];
        if (!command) throw new Error(`Неизвестная команда: ${cmd.type}`);
        const result = await command(cmd, socket.data as (message: object) => void);
        (socket.data as Client)({ type: 'reply', requestId: cmd.requestId, ...(result ?? {}) });
      } catch (error) { (socket.data as Client)({ type: 'error', message: String(error), requestId: cmd?.requestId, ...(error instanceof NodeImagesRejected && {nodeImagesRejected:true}), ...(cmd?.type === 'send' && typeof cmd.clientMessageId === 'string' && { clientMessageId: cmd.clientMessageId }) }); }
    },
  },
});

// Loading and resuming sessions can publish events.
sessions.load(secretaryFolder);
const appsChanged = () => publish({ type: 'apps_changed' });
serveMcp(sessions, { todo, android, onAppsChanged: appsChanged, cameraFrame: camera.request });
servePreview();
sessions.resumePending();
sessions.schedules.tick();
reconcileAssignments(sessions);
setInterval(() => {
  sessions.schedules.tick();
  reconcileAssignments(sessions);
}, 30_000);

console.log(`Secretary: ${server.url}`);

const socialSources = hostSources(process.env);
const onboardingAssets = new Set(['/login.js', '/login-page.js', '/onboarding.js']);
const onboardingCsp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' https: http://localhost:* http://127.0.0.1:*; img-src 'self' data:; frame-ancestors 'none'";

function handleRequest(request: Request, server: any) {
    const url = new URL(request.url);
    if (url.pathname === '/node/pair') return nodes.pair(request);
    if (url.pathname === '/node') {
      const nodeId = nodes.authorize(request);
      if (!nodeId) return new Response(null, {status:401});
      return server.upgrade(request, {data:{nodeId}}) ? undefined : new Response(null,{status:400});
    }
    if (url.pathname === '/health' && request.method === 'GET')
      return Response.json({ ok: true, app: 'secretary' }, { headers: { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' } });
    if (onboardingAssets.has(url.pathname) && request.method === 'GET')
      return new Response(Bun.file(`${webDir}/public${url.pathname}`), { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' } });
    if (url.pathname === '/api/connect') return auth.connect(request, server.requestIP(request)?.address ?? 'unknown');
    if (request.method === 'GET' && (url.pathname === '/connect' || url.pathname === '/connect.js')) {
      const script = url.pathname.endsWith('.js');
      return new Response(Bun.file(`${webDir}/public/connect.${script ? 'js' : 'html'}`), {headers:{
        'Content-Type': script ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8',
        'Cache-Control':'no-store',
      }});
    }
    if (url.pathname === '/pair' && request.method === 'POST') {
      // Без проверки Origin: credential здесь — одноразовый 10-минутный код + rate-limit,
      // а кука HttpOnly/Secure/SameSite=Strict всё равно остаётся в браузере жертвы.
      // Проверка резала свежие входы из WebView приложения (чужой Origin → белый «Forbidden»).
      return request.formData().then(form => {
        const token = auth.pair(String(form.get('code') || ''), server.requestIP(request)?.address ?? 'unknown');
        if (!token) return new Response('Неверный или просроченный код.', { status: 401 });
        const cookie = sessionCookie(token);
        if (request.headers.get('accept')?.includes('application/json'))
          return Response.json({ ok: true }, { headers: { 'Set-Cookie': cookie, 'Cache-Control': 'no-store' } });
        return new Response(null, { status: 303, headers: { 'Location': '/', 'Set-Cookie': cookie, 'Cache-Control': 'no-store' } });
      }).catch(() => new Response('Invalid request', { status: 400 }));
    }
    if (url.pathname === '/movie-picker/' && request.method === 'GET') return moviePickerShell();
    const device = auth.pairedDevice(request);
    if (!device) {
      if (url.pathname === '/' && request.method === 'GET') return new Response(Bun.file(`${webDir}/public/setup.html`), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': onboardingCsp } });
      const headers = new Headers({'Cache-Control':'no-store'});
      if (url.pathname === '/api/geo' && request.headers.get('X-Secretary-Host') === replyHello(db).replyHost)
        headers.set('X-Secretary-Host-Matched','1');
      return new Response('Unauthorized', {status:401, headers});
    }
    if ((request.method !== 'GET' || url.pathname === '/ws') && !sameOrigin(request, url)) return new Response('Forbidden', { status: 403 });
    // Android DownloadManager forwards the login cookie but cannot set our custom header.
    const downloadHost = request.method === 'GET' && url.pathname.startsWith('/api/artifacts/') && url.pathname.endsWith('/download')
      ? url.searchParams.get('host') : null;
    const expectedHost = request.headers.get('X-Secretary-Host') ?? downloadHost;
    if (expectedHost && expectedHost !== replyHello(db).replyHost)
      return new Response('Подключён другой Host', {status:409, headers:{'X-Secretary-Host-Mismatch':'1'}});
    if (url.pathname === '/api/connect/sources') return socialSources(request,auth.identity(request));
    if (url.pathname === '/api/geo') return geoResponse(db, replyHello(db).replyHost, auth.identity(request)!, request);
    if (request.method === 'GET' && (url.pathname === '/api/android/update' || url.pathname === '/api/android/update.apk'))
      return androidUpdate(secretaryFolder, url.pathname.endsWith('.apk'));
    if (url.pathname.startsWith('/api/artifacts/')) {
      if (!expectedHost) return new Response(null,{status:403});
      return artifactResponse(db,request,url.pathname,id=>publish({type:'artifact_changed',id}));
    }
    const app = url.pathname.match(/^\/apps\/([^/]+)\/(pin|unpin)$/);
    if ((url.pathname === '/apps' && request.method === 'GET') || (app && request.method === 'POST')) {
      const result = app ? setAppPinned(app[1], app[2] === 'pin') : listApps();
      return result.then(data => {
        if (app) appsChanged();
        return Response.json(data, { headers: { 'Cache-Control': 'no-store' } });
      },
        error => new Response('Приложение недоступно', { status: error instanceof AppNotFound ? 404 : 500 }));
    }
    if (url.pathname === '/files' && (request.method === 'POST' || request.method === 'HEAD')) {
      const identity = auth.identity(request);
      if (!identity) return new Response(null,{status:401});
      const scope = auth.uploadScope(identity);
      if ((request.method === 'HEAD' || request.headers.has('X-Upload-Id')) && (!expectedHost || request.headers.get('X-Upload-Scope') !== scope))
        return new Response(null,{status:403});
      if (request.method === 'HEAD') return new Response(null,{status:204, headers:{'Cache-Control':'no-store'}});
      return saveFile(request, undefined, scope).then(file => auth.active(identity)
        ? Response.json(file) : new Response(null,{status:401}), () => new Response('Не удалось сохранить файл', {status:400}));
    }
    const stored = url.pathname.match(/^\/files\/([^/]+)\/([^/]+)$/);
    if (stored && request.method === 'GET')
      return fileResponse(stored[1], stored[2], url.searchParams.has('download'), undefined, url.searchParams.has('preview'), request.headers.has('If-Range') ? null : request.headers.get('Range')).then(response => response ?? new Response('Not found', {status:404}));
    if (url.pathname === '/movie-picker/api/history') return moviePickerApi(request);
    if (url.pathname.startsWith('/movie-picker/')) return new Response('Not found', { status: 404 });
    if (url.pathname === '/voice/turn' && request.method === 'POST') {
      const size = Number(request.headers.get('content-length'));
      if (!size || size > 20 * 1024 * 1024) return new Response('Запись слишком большая', {status:413});
      return request.arrayBuffer().then(bytes => turnComplete(new Uint8Array(bytes))).then(complete => Response.json({complete}));
    }
    if (url.pathname === '/voice' && request.method === 'POST') {
      const size = Number(request.headers.get('content-length'));
      if (!size || size > 20 * 1024 * 1024) return new Response('Запись слишком большая', {status: 413});
      return request.arrayBuffer().then(bytes => transcribe(new Uint8Array(bytes))).then(text => Response.json({text}), error => new Response(error.message, {status: 500}));
    }
    if (url.pathname === '/model-details') {
      const harness = url.searchParams.get('harness') || '';
      if (!sessions.harnesses.includes(harness)) return new Response('Harness недоступен на этом Host', { status: 400 });
      return Promise.resolve().then(() => modelDetails(harness, true)).then(result => Response.json(result), error => new Response(String(error), { status: 500 }));
    }
    if (url.pathname === '/harnesses')
      return Response.json({ harnesses: sessions.harnesses });
    if (url.pathname === '/codex/limits' && request.method === 'GET')
      return codexRateLimits().then(limits => Response.json(limits, { headers: { 'Cache-Control': 'no-store' } }), error => new Response(error.message, { status: 500 }));
    if (url.pathname === '/codex/limits/reset') {
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      const key = request.headers.get('Idempotency-Key');
      if (!key || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(key))
        return new Response('Некорректный ключ запроса', { status: 400 });
      return consumeCodexReset(key).then(result => Response.json(result), () => new Response(null, { status: 502 }));
    }
    if (url.pathname === '/opencode/limits')
      return opencodeLimits().then(limits => Response.json(limits), error => new Response(error.message, { status: 500 }));
    if (url.pathname === '/orcarouter/limits')
      return orcarouterLimits().then(limits => Response.json(limits, { headers: { 'Cache-Control': 'no-store' } }));
    if (url.pathname === '/settings/owner') {
      if (request.method === 'GET') return Response.json({ name: ownerName(secretaryFolder) }, { headers: { 'Cache-Control': 'no-store' } });
      if (request.method === 'PUT') {
        // Имя — единственное поле, 1 КБ хватает с запасом; больше — мусорный или вредоносный запрос.
        const size = Number(request.headers.get('content-length'));
        if (!size || size > 1024) return new Response('Слишком большой запрос', { status: 413 });
        return request.json().then(data => Response.json({ name: saveOwnerName(secretaryFolder, data?.name) }))
          .catch(error => new Response(error instanceof OwnerError ? error.message : 'Не удалось сохранить имя', { status: 400 }));
      }
      return new Response(null, { status: 405 });
    }
    if (url.pathname === '/settings/agent-view') {
      if (request.method !== 'GET') return new Response(null, {status:405});
      return agentView(secretaryFolder, sessions, url.searchParams.get('session')).then(data => Response.json(data, {headers:{'Cache-Control':'no-store'}}), error => new Response(String(error), {status:400}));
    }
    if (url.pathname === '/settings/video') {
      if (request.method === 'GET') return Bun.file(videoIntervalFile).exists().then(exists => exists ? Bun.file(videoIntervalFile).text() : '1').then(interval => Response.json({interval}));
      if (request.method === 'PUT') return request.text().then(value => { if (!['1', '2'].includes(value)) throw new Error('Недопустимая частота кадров'); return Bun.write(videoIntervalFile, value); }).then(() => new Response(null, {status:204}), error => new Response(String(error), {status:400}));
      return new Response(null, {status:405});
    }
    if (url.pathname === '/voice/options' && request.method === 'GET') {
      return Promise.all([voiceOptions(), ttsOptions()]).then(([asr, tts]) =>
        Response.json({asr, tts}, {headers:{'Cache-Control':'no-store'}}));
    }
    if (url.pathname === '/settings/voice') {
      if (request.method === 'GET') return voiceModel().then(model => Response.json({model}), error => new Response(String(error), {status: 500}));
      if (request.method === 'PUT') return request.text().then(setVoiceModel).then(() => new Response(null, {status: 204}), error => new Response(String(error), {status: 400}));
      return new Response(null, {status: 405});
    }
    if (url.pathname === '/settings/tts-voice') {
      if (request.method !== 'PUT') return new Response(null, {status:405});
      return request.text().then(setTtsVoice).then(() => new Response(null, {status:204}), error => new Response(String(error), {status:400}));
    }
    if (url.pathname === '/settings/tts') {
      if (request.method === 'GET') return ttsEngine().then(engine => Response.json({engine}), error => new Response(String(error), {status:500}));
      if (request.method === 'PUT') return request.text().then(setTtsEngine).then(() => new Response(null, {status:204}), error => new Response(String(error), {status:400}));
      return new Response(null, {status:405});
    }
    if (url.pathname === '/settings/skills') return skillSettings(request, url, sessions.approvals.skills);
    if (url.pathname === '/settings/memory') return memorySettings(request, url, memory);
    const role = url.pathname.match(/^\/settings\/agents\/(secretary|specialist)$/)?.[1] as Role | undefined;
    if (role) {
      const file = Bun.file(instructionsFile(secretaryFolder, role));
      if (request.method === 'GET') return file.exists().then(async exists => Response.json({ text: exists ? await file.text() : '', system: role === 'secretary' ? secretaryPrompt(sessions.intermediateReports, sessions.experimentalMode) : SPECIALIST_PROMPT }), error => new Response(String(error), { status: 500 }));
      if (request.method === 'PUT') {
        if (role === 'specialist') return request.text().then(text => Bun.write(file, text)).then(() => new Response(null, { status: 204 }), error => new Response(String(error), { status: 500 }));
        return request.text().then(text => {
          saveInstructions(secretaryFolder, text);
          return new Response(null, { status: 204 });
        }).catch(error => new Response(error instanceof OwnerError ? error.message : 'Не удалось сохранить инструкции', { status: 400 }));
      }
      return new Response(null, { status: 405 });
    }
    if (url.pathname === '/settings/specialist-model') {
      if (request.method === 'GET') return Response.json(specialistModel(secretaryFolder));
      if (request.method === 'PUT') return request.json().then(async settings => {
        if (settings) await sessions.check(settings);
        setSpecialistModel(secretaryFolder, settings);
      }).then(() => new Response(null, { status: 204 }), error => new Response(String(error), { status: 400 }));
      return new Response(null, { status: 405 });
    }
    if (url.pathname === '/ws') {
      const identity = auth.identity(request);
      if (!identity) return new Response('Unauthorized',{status:401});
      const failureProfile = new Bun.CryptoHasher('sha256').update('dismissals:' + identity).digest('hex');
      return server.upgrade(request,{data:{device,identity,failureProfile}}) ? undefined : new Response('WebSocket upgrade failed', { status: 400 });
    }
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    if (path.includes('..')) return new Response('Not found', { status: 404 });
    if (/^\/assets\/index-[\w-]{8}\.(js|css)$/.test(path)) {
      const file = Bun.file(`${webDir}/dist${path}`);
      const headers = new Headers({'Content-Type':file.type, 'Cache-Control':'no-cache', 'Vary':'Accept-Encoding'});
      const encodings = request.headers.get('Accept-Encoding')?.toLowerCase().split(',').map(value => value.trim());
      if (!request.headers.has('Range') && encodings?.includes('gzip')) {
        const compressed = Bun.file(`${webDir}/dist${path}.gz`);
        if (compressed.size > 0 && file.size > 0) {
          headers.set('Content-Encoding', 'gzip');
          return new Response(compressed, {headers});
        }
      }
      return new Response(file, {headers});
    }
    // Only the isolated interpreter worker needs WebAssembly compilation.
    if (/^\/assets\/visual\.worker-[\w-]+\.js$/.test(path))
      return new Response(Bun.file(`${import.meta.dir}/../web/dist${path}`), {headers:{'Content-Security-Policy':"default-src 'none'; script-src 'wasm-unsafe-eval'"}});
    return new Response(Bun.file(`${import.meta.dir}/../web/dist${path}`), { headers: { 'Cache-Control': ['/index.html', '/build-version.json', '/sw.js'].includes(path) ? 'no-store' : 'no-cache' } });
}
