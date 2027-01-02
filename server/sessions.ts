import { SessionCreationRejected, type NewSession, type SessionSettings } from './session-creation';
import {latestEvent,eventById,parseEventRow} from './event-archive';
import { DeviceActions, recoverDevices } from './device-actions';
import {prepareWatch} from './assignment-watch';
import {recordNotice} from './notification-log';
import { newFolderLimit } from './new-folder';
import { Jobs } from './jobs';
import { SwitchPolicy } from './switch';
import { subscriptions, type Subscriptions } from './subscriptions';
import { recoverVoice } from './voice-operations';
import { discardCheckouts, resumeCheckouts } from './artifacts';
import { saveNote } from './notes';
import { validNodeFolder } from './node-folder.js';
import { restoreReplies, replyHello, unreadCounts, unreadReply } from './replies';
import { CreationReceipts } from './mcp-creation';
import { returnRoute } from './queue';
import { ReportOutbox } from './report-outbox';
import { CallTasks } from './call-tasks';
import { FactAccess } from './fact-access';
import { Skills } from './skills';
import { Secrets } from './secrets';
import { Sudo } from './sudo';
import { Schedules } from './schedules';
import { recall } from './database';
import type { Database } from 'bun:sqlite';
import { standardFinal, chatHistory, reportText, usageLimitText } from './chat';
import { hostPath, mcpUrl as defaultMcpUrl } from './config';
import type { Turn } from './harness';
import { FILE_OUTPUT, GROUP_PROMPT, secretaryPrompt, VOICE_PROMPT, SPECIALIST_PROMPT, specialistPrompt } from './persona';
import { isInternal, isSpecialist, SECRETARY_ID, type SessionRow } from './session-id';
import { Session } from './session';
import { hostDenial, allowedModels } from './model-policy';

type OwnerPreference = 'experimentalMode' | 'intermediateReports' | 'fastMode';

type Options = {
  devices?:DeviceActions;
  deviceAccess?:(peer:object)=>boolean;
  prepareLocalFolder?(folder:string,maxNew:number):void;
  textRoot?:string;
  subscriptions?: Subscriptions;
  nodes?: {
    prepareFolder?(id:string,folder:string,maxNew:number):Promise<void>;
    onRevoke?: (id: string) => void;
    list(): Array<{ id: string; name: string; online: boolean; maxImages?: number; parentNodeId?: string; platform?: string; harnesses: string[]; home: string }>;
    turn(nodeId: string, sessionId: number, harness: string): Turn;
  };
  turns: Record<string, Turn>;
  checkModel: (harness: string, model: string, reasoning: string) => Promise<void>;
  onEvent: (session: Session, event: any, cursor?: number, queuedAt?: number) => void;
  onChange: () => void;
  publish?: (event: { type: 'notesChanged'; sessionId: number } | ReturnType<typeof unreadCounts> | { type: 'replySeen'; cursor: number; sessionId: number } | { type: OwnerPreference; enabled: boolean }) => void;
  mcpUrl?: string;
};

export class Sessions {
  readonly callTasks = new CallTasks(this, settings => {
    const session = this.insert(settings);
    session.callTask = true;
    return session;
  });
  readonly facts: FactAccess;
  readonly schedules: Schedules;
  readonly creations: CreationReceipts;
  private readonly reports: ReportOutbox;
  approvals!: { skills: Skills; secrets: Secrets; sudo: Sudo };
  private all = new Map<number, Session>();
  private folder = '';
  private restricted = false;
  get voiceMcp() { return this.restricted; }
  private tokens = new Map<number, string>();

  get experimentalMode() {
    return !!this.db.query("SELECT 1 FROM owner_settings WHERE name='experimentalMode' AND enabled=1").get();
  }

  get intermediateReports() {
    return !this.db.query("SELECT 1 FROM owner_settings WHERE name='intermediateReports' AND enabled=0").get();
  }

  setFastMode(enabled: unknown) {
    this.setPreference('fastMode', enabled);
    if (!enabled) this.get(SECRETARY_ID).clearKnowledgeContext();
    if (!enabled) this.get(SECRETARY_ID).cancelDevices();
  }
  setExperimentalMode(enabled: unknown) {
    const changed = this.experimentalMode !== enabled;
    this.setPreference('experimentalMode', enabled);
    if (!changed) return;
    this.countsChanged = true;
    this.publishReadState();
  }
  setIntermediateReports(enabled: unknown) { this.setPreference('intermediateReports', enabled); }

  private setPreference(type: OwnerPreference, enabled: unknown) {
    if (typeof enabled !== 'boolean') throw new Error('enabled должен быть boolean');
    this.db.query('INSERT OR REPLACE INTO owner_settings (name, enabled) VALUES (?, ?)').run(type, Number(enabled));
    this.options.publish?.({ type, enabled });
  }

  replySeen(cursor: number, sessionId = SECRETARY_ID, replyHost?: string) {
    if (!Number.isSafeInteger(cursor) || cursor <= 0) throw new Error('Некорректный cursor');
    if (!Number.isSafeInteger(sessionId)) throw new Error('Некорректный sessionId');
    if (replyHost !== undefined && replyHost !== replyHello(this.db).replyHost) throw new Error('Другой Host');
    const pending = this.get(sessionId).pendingReply;
    if (pending?.cursor === cursor) {
      // Only a successful turn can turn this observation into a receipt.
      pending.seenAt ??= Date.now();
      pending.receipt ??= Promise.withResolvers<boolean>();
      return pending.receipt.promise;
    }
    const row = this.db.query('SELECT seen FROM chat_replies WHERE cursor = ? AND session_id = ?')
      .get(cursor, sessionId) as {seen: number} | null;
    if (!row) throw new Error('Ответ не найден');
    if (row.seen) return true;
    this.db.transaction(() => {
      const result = this.db.query('UPDATE secretary_replies SET seen = 1 WHERE cursor = ? AND session_id = ?').run(cursor, sessionId);
      if (!result.changes) throw new Error('Не удалось сохранить прочтение');
    })();
    this.pendingSeen.set(cursor, sessionId);
    this.countsChanged = true;
    this.publishReadState();
    return true;
  }

  mcpRole(row: SessionRow) {
    if (row.id === SECRETARY_ID) return 'secretary';
    if (isSpecialist(row)) return 'specialist';
    if (row.node_id !== null || row.orphaned_worker || !row.parent_id) return;
    const parent = this.all.get(row.parent_id);
    if (!parent) return;
    if (row.group_lead) {
      const owner = parent.info;
      if (isSpecialist(owner) && owner.node_id === null) return 'lead';
    } else if (!isInternal(row)) return 'recall';
  }

  authorizeMcp(id: number, authorization: string | null) {
    const session = this.all.get(id);
    const token = session?.inPilot ? session.skillToken : session?.frameToken ?? session?.procedureToken ?? session?.replyToken ?? this.tokens.get(id);
    if (!session || session.revoked || !token || authorization !== `Bearer ${token}`) return false;
    const role = this.mcpRole(session.info);
    return role === 'secretary' || role === 'specialist' || ((role === 'lead' || role === 'recall') && session.managingGroup);
  }

  readonly jobs: Jobs;

  private switches: SwitchPolicy;
  private switchTarget(id:unknown) {
    if (!Number.isSafeInteger(id)) throw Error('Неверный номер сессии');
    const session = this.get(id);
    session.requireAccess();
    const row = session.info;
    if (row.node_id !== null || row.hidden || row.orphaned_worker || isInternal(row) || session.callTask)
      throw Error('Замещение недоступно для этой сессии');
    return session;
  }
  private switchPairs() {
    const models = [...this.all.values()].filter(s => !s.revoked && !s.callTask).map(s=>s.info)
      .filter(row => row.node_id === null && !row.hidden && !row.orphaned_worker && !isInternal(row));
    return this.switches.sources(models);
  }
  switchSources() {
    return {sources:this.switchPairs().map(({sourceId,harness,model})=>({sourceId,harness,model}))};
  }
  private switchPair(sourceId:unknown) {
    const pair = this.switchPairs().find(p => p.sourceId === sourceId);
    if (!pair) throw Error('Основной маршрут изменился. Обновите настройки');
    return pair;
  }
  switchSettings(sourceId:unknown) {
    return this.switches.view(this.switchPair(sourceId));
  }
  saveSwitchSettings(sourceId:unknown, settings:Parameters<SwitchPolicy['save']>[1], revision:unknown) {
    const pair = this.switchPair(sourceId);
    this.switches.save(pair,settings,revision);
    for (const session of this.all.values()) {
      if (session.info.harness === pair.harness && session.info.model === pair.model) session.recheckSwitch();
    }
    return this.switches.view(pair);
  }
  switchDecision(cmd:any) {
    const session = this.switchTarget(cmd.id);
    if (this.switches.decide(cmd)) session.recheckSwitch();
    return {id:session.id,switchOffer:session.switchOffer};
  }

  constructor(readonly db: Database, private options: Options) {
    prepareWatch(db);
    this.jobs = new Jobs(db, this.all);
    this.switches = new SwitchPolicy(db,options.subscriptions ?? subscriptions([], ''),options.onChange);
    this.creations = new CreationReceipts(db);
    this.schedules = new Schedules(db, this);
    this.facts = new FactAccess(db, this, options.textRoot);
    this.reports = new ReportOutbox(db, this.all, this.schedules);
    if (options.nodes) options.nodes.onRevoke = id => {
      for (const session of this.all.values()) {
        if (session.info.node_id === id) this.revoke(session);
      }
    };
  }

  renewToken(id: number) { this.tokens.set(id, Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')); }

  private revoke(session: Session) {
    this.schedules.disable(session.id);
    session.stop();
  }

  get nodes() {
    const enabled = this.harnesses;
    return (this.options.nodes?.list() ?? []).map(node => ({
      ...node, harnesses: node.harnesses.filter(h => enabled.includes(h)),
    }));
  }

  get harnesses() { return Object.keys(this.options.turns); }

  // Loads every Session. Turns that were running when Secretary died are marked interrupted;
  // their messages already in flight become delivery_uncertain inside each queue.
  load(secretaryFolder: string) {
    restoreReplies(this.db);
    this.folder = secretaryFolder;
    resumeCheckouts(secretaryFolder);
    const emit = (id: number, event: object) => this.get(id).emit(event);
    this.approvals = { skills: new Skills(secretaryFolder, emit, () => this.facts.skills.enabled), secrets: new Secrets(secretaryFolder, emit), sudo: new Sudo(emit) };
    this.db.transaction(() => {
      this.db.run("UPDATE sessions SET status = 'stopped' WHERE id IN (SELECT session_id FROM stopping_sessions)");
      this.db.run('DELETE FROM stopping_sessions');
      recoverVoice(this.db);
      recoverDevices(this.db);
    })();
    const rows = this.db.query('SELECT * FROM sessions ORDER BY id').all() as SessionRow[];
    if (!rows.length) {
      // Первый запуск: дефолт зависит от доступных harness (на hosted с SECRETARY_HARNESSES=opencode это OpenCode).
      const harness = this.harnesses.includes('claude') ? 'claude' : this.harnesses[0];
      const allowed = harness === 'opencode' ? allowedModels() : [];
      this.insert(harness === 'opencode'
        ? { harness, model: allowed[0] ?? 'pag/muse-spark-1.3-contributor', reasoning: allowed.length ? null : 'high', folder: secretaryFolder }
        : harness === 'agy'
          ? { harness, model: '', reasoning: null, folder: secretaryFolder }
          : { harness, model: 'opus', reasoning: null, folder: secretaryFolder });
    }
    else for (const row of rows) {
      // OpenCode держит MCP-серверы в своей сессии: неудачное рукопожатие (рестарт застал resume)
      // навсегда выкидывает инструменты secretary из её каталога, а resume их не возвращает —
      // лечит только session/new. Поэтому после рестарта opencode-сессии начинают заново,
      // а история подставляется из базы тем же путём, что при смене harness.
      const session = this.db.transaction(() => {
        const hadHarnessSession = row.harness_session_id;
        if (row.harness === 'opencode' && row.harness_session_id) {
          row.harness_session_id = null;
          this.db.query('UPDATE sessions SET harness_session_id = NULL WHERE id = ?').run(row.id);
        }
        const session = this.attach(row);
        if (row.status === 'running') session.recoverInterrupted(!!hadHarnessSession);
        session.applyNextModel();
        return session;
      })();
      if (this.options.nodes && session.revoked) this.revoke(session);
    }
    this.get(SECRETARY_ID).ownerReplies.drain();
    this.reports.restore();
    this.jobs.restore();
  }

  // Messages confirmed before a restart go now. Call once adapters listen.
  resumePending(nodeId?: string) {
    for (const session of this.all.values()) {
      if (nodeId === undefined || session.info.node_id === nodeId) session.resumePending(true);
    }
  }

  saveNote(sessionId: number, id: unknown, text: unknown, title?: unknown) {
    saveNote(this.db, sessionId, id, text, title);
    this.options.publish?.({ type: 'notesChanged', sessionId });
  }

  get(id: unknown) {
    const session = this.all.get(Number(id));
    if (!session) throw new Error('Сессия не найдена');
    return session;
  }

  // The caller authorizes the Owner or Secretary on this Host. Never infer a destination from a name.
  sendToSpecialist(threadId: number, message: string, { dictation, returnVoice, clientMessageId, immediate, delegated = false, independentVoice = false, mode, parent }: { dictation?: boolean; parent?:number; returnVoice?:(text:string)=>void; delegated?: boolean; independentVoice?: boolean; clientMessageId?: string; immediate?: boolean; mode?: import('./queue').DeliveryMode } = {}) {
    if (!Number.isSafeInteger(threadId)) throw new Error('Некорректный threadId');
    const target = this.get(threadId);
    const row = target.info;
    if (!isSpecialist(row) || isInternal(row) || row.hidden) throw new Error('Нужен открытый тред Specialist');
    if (hostDenial(this.harnesses, row)) throw new Error('Агент или модель недоступны на Host');
    target.requireAccess();
    const legacyMode = delegated && !independentVoice
      ? immediate === undefined ? 'auto' : immediate ? 'interrupt' : 'follow_up'
      : undefined;
    delegated = delegated && row.parent_id === null;
    let receipt;
    if (mode === undefined) target.send(message, undefined, { immediate, clientMessageId, ownerInput: dictation ? 'dictation' : false, delegated, mode: legacyMode, independentVoice, parent });
    else receipt = target.sendDelegated(message, mode, clientMessageId, delegated, independentVoice, parent,returnVoice);
    const status = target.queue.list().some(item => !item.delivering) ? 'queued' : target.info.status;
    return { id: target.id, status, ...receipt };
  }

  getLocal(id: unknown) {
    const session = this.get(id);
    if (session.info.node_id !== null) throw new Error('Команда доступна только на Host');
    return session;
  }

  rows(parentId?: number) {
    const rows = parentId === undefined
      ? this.db.query('SELECT * FROM sessions ORDER BY id').all()
      : this.db.query('SELECT * FROM sessions WHERE parent_id=? ORDER BY id').all(parentId);
    return (rows as SessionRow[]).filter(row => this.all.has(row.id));
  }

  list(rows = this.rows()) {
    return rows.map(info => {
      const session = this.get(info.id);
      return { ...info, switchOffer:session.switchOffer, harnessRetry:session.harnessRetry,
        runningSince:session.runningSince, interruptTarget:session.interruptTarget, internal:isInternal(info), secretary:info.id === SECRETARY_ID };
    });
  }

  children(parentId: number) { return [...this.all.values()].filter(s => s.info.parent_id === parentId); }

  recall(id: number, query: string) {
    const row = this.get(id).info;
    let after = this.facts.afterEvent(id);
    const role = this.mcpRole(row);
    if (role === 'lead' || role === 'recall') {
      const reset = latestEvent(this.db, id, 'context_reset', after);
      if (reset) after = reset.rowid;
    }
    return recall(this.db, id, query, after, id===SECRETARY_ID ? undefined : this.get(id).personalChat);
  }
  chatHistory(id: unknown, limit: number, personal?:boolean | number) { const target = this.get(id); return chatHistory(this.db, target.id, limit, this.facts.afterEvent(target.id), target.id === SECRETARY_ID ? undefined : personal); }

  stop(id: unknown) {
    const session = this.get(id);
    const descendants = this.children(session.id);
    for (const child of descendants) descendants.push(...this.children(child.id));
    session.stop(descendants);
    const stopped = new Set([session.id, ...descendants.map(s => s.id)]);
    for (const entry of this.creating) {
      if (stopped.has(entry.parentId)) entry.cancelled = true;
    }
    // Reject delayed HTTP bodies, including those that haven't reserved a child yet.
    for (const id of stopped) if (this.tokens.has(id) && id !== SECRETARY_ID) this.renewToken(id);
  }

  private creating = new Set<{parentId:number; cancelled:boolean}>();

  // Cover both model validation and MCP worktree preparation before a child row exists.
  reserveChild(parentId: number) {
    this.get(parentId).requireAccess();
    const entry = {parentId, cancelled:false};
    this.creating.add(entry);
    return {
      check() { if (entry.cancelled) throw new Error('Поручение отменено'); },
      [Symbol.dispose]: () => { this.creating.delete(entry); },
    };
  }

  creatingChild(parentId: number) {
    return [...this.creating].some(entry => entry.parentId === parentId);
  }

  async create(settings: NewSession) {
    let nodeId: string | null, folder: string;
    try {
      if (typeof settings.folder !== 'string' || !settings.folder) throw new Error('Не указана папка');
      const parent = settings.parentId == null ? null : this.get(settings.parentId).info;
      nodeId = settings.nodeId === undefined ? parent?.node_id ?? null : settings.nodeId;
      if (parent && parent.id !== SECRETARY_ID && parent.node_id !== nodeId) {
        const target = this.nodes.find(n=>n.id===nodeId);
        if (!isSpecialist(parent) || !target || (parent.node_id && target.parentNodeId!==parent.node_id))
          throw new Error('Машина недоступна для Worker');
      }
      if (settings.groupLead && (!parent || !isSpecialist(parent) || nodeId !== null))
        throw new Error('Группу создаёт только Specialist на Host');
      using reservation = parent ? this.reserveChild(parent.id) : null;
      await this.check(settings, nodeId);
      reservation?.check();
      if (parent) this.get(parent.id).requireAccess();
      if (nodeId === null) {
        if (/^(?:[a-z]:|\\|\/\/)/i.test(settings.folder) || settings.folder.includes('\0'))
          throw new Error('Недопустимый путь на Host');
        folder = hostPath(settings.folder);
      } else {
        if (this.requireNode(nodeId).parentNodeId && settings.folder!=='/workspace') throw Error('Рабочая папка VM — /workspace');
        if (!validNodeFolder(settings.folder, this.requireNode(nodeId).platform))
          throw new Error('Нужен абсолютный путь на выбранной машине');
        folder = settings.folder;
      }
      if (!parent || parent.id === SECRETARY_ID) {
        const platform=nodeId===null ? process.platform : this.requireNode(nodeId).platform;
        const previous = this.db.query('SELECT DISTINCT folder FROM sessions WHERE node_id IS ?').all(nodeId) as {folder:string}[];
        const maxNew = newFolderLimit(folder, platform, previous);
        if (nodeId !== null) {
          await this.options.nodes?.prepareFolder?.(nodeId,folder,maxNew);
          reservation?.check();
          this.requireNode(nodeId);
          parent && this.get(parent.id).requireAccess();
        } else this.options.prepareLocalFolder?.(folder,maxNew);
      }
    } catch (cause) {
      throw new SessionCreationRejected(cause instanceof Error ? cause.message : String(cause), { cause });
    }
    const session = this.insert({ ...settings, nodeId, folder });
    this.options.onChange();
    return session;
  }

  private changing = new Set<number>();

  async changeModel(caller: number, args: Record<string, unknown>, target: () => Session,
    catalog: (harness:string) => Promise<{id:string; supportedReasoningEfforts:{reasoningEffort:string}[]}[]>) {
    const session = target();
    const id = session.id;
    if (this.changing.has(id)) throw Error('Смена модели ещё проверяется');
    const before = session.info;
    const key = args.clientMessageId as string;
    const intent = JSON.stringify([args.harness, args.model, args.reasoning]);
    const saved = this.db.query('SELECT * FROM model_changes WHERE request_id=?').get(key) as
      {session_id:number;caller:number;intent:string;pending:number} | null;
    const result = () => {
      const {harness,model,reasoning} = session.info;
      return {id, current:{harness,model,reasoning}, next:session.nextModel, observed:session.observedModel ?? null};
    };
    if (saved) {
      if (saved.session_id !== id || saved.caller !== caller || saved.intent !== intent) throw Error('UUID уже использован для другой смены');
      if (saved.pending) session.applyNextModel();
      return result();
    }
    if (session.nextModel) throw Error('Уже назначена смена со следующего хода');
    const harness = (args.harness ?? before.harness) as string;
    if (harness !== before.harness && !args.model) throw Error('При смене harness укажите модель');
    const model = (args.model ?? before.model) as string;
    const reasoning = (args.reasoning ?? (model === before.model && harness === before.harness ? before.reasoning : null)) as string | null;
    const settings = {harness,model,reasoning};
    this.changing.add(id);
    try {
      if (hostDenial(this.harnesses, settings)) throw Error('Модель недоступна на Host');
      const entry = (await catalog(harness)).find(m => m.id === model);
      if (!entry || (reasoning !== null && !entry.supportedReasoningEfforts.some(e => e.reasoningEffort === reasoning)))
        throw Error('Модель или reasoning отсутствуют в каталоге');
      const current = target().info;
      if (current.harness !== before.harness || current.model !== before.model || current.reasoning !== before.reasoning ||
          hostDenial(this.harnesses, settings)) throw Error('Настройки изменились во время проверки');
      this.db.run('INSERT INTO model_changes(request_id,session_id,caller,intent,settings,pending) VALUES(?,?,?,?,?,1)',
        [key,id,caller,intent,JSON.stringify(settings)]);
      session.applyNextModel();
      this.options.onChange();
      return result();
    } finally { this.changing.delete(id); }
  }

  async configure(id: unknown, settings: SessionSettings) {
    const session = this.get(id);
    if (this.changing.has(session.id) || session.nextModel) throw Error('Уже назначена смена модели');
    this.changing.add(session.id);
    try { await this.check(settings, session.info.node_id); }
    finally { this.changing.delete(session.id); }
    session.requireAccess();
    const wasRestricted = hostDenial(this.harnesses, session.info) === 'model';
    session.configure(settings.harness, settings.model, settings.reasoning);
    if (session.info.node_id !== null) session.resumePending();
    else if (wasRestricted) session.resumePending(true);
    this.options.onChange();
  }

  setHidden(id: unknown, hidden: boolean) {
    this.get(id).setHidden(hidden);
    this.options.onChange();
  }

  delete(id: unknown) {
    const session = this.get(id);
    this.facts.beforeDelete(session.info);
    session.delete();
    if (this.folder) discardCheckouts(this.folder,session.id);
    this.all.delete(session.id);
    this.tokens.delete(session.id);
    this.options.publish?.(unreadCounts(this.db));
    this.options.onChange();
  }

  private requireNode(id: string) {
    const node = this.nodes.find(n => n.id === id);
    if (!node) throw new Error('Node не найдена или доступ отозван');
    return node;
  }

  async check({ harness, model, reasoning }: SessionSettings, nodeId: string | null = null) {
    const denial = hostDenial(this.harnesses, {harness, model});
    if (denial === 'harness' || typeof model !== 'string' || !model) throw new Error('Некорректные настройки сессии');
    if (denial === 'model') throw new Error('Модель недоступна на этом Host');
    if (nodeId !== null) {
      if (reasoning !== null && typeof reasoning !== 'string') throw new Error('Некорректный уровень reasoning');
      const node = this.requireNode(nodeId);
      if (!node.harnesses.includes(harness)) throw new Error('Harness недоступен на Node');
      return;
    }
    if (reasoning !== null) await this.options.checkModel(harness, model, reasoning);
  }

  private insert(s: NewSession) {
    const result = this.db.query("INSERT INTO sessions (harness, model, folder, status, parent_id, name, reasoning, branch, node_id, group_lead) VALUES (?, ?, ?, 'idle', ?, ?, ?, ?, ?, ?)").run(s.harness, s.model, s.folder, s.parentId ?? null, s.name ?? null, s.reasoning, s.branch ?? null, s.nodeId ?? null, Number(!!s.groupLead));
    return this.attach(this.db.query('SELECT * FROM sessions WHERE id = ?').get(Number(result.lastInsertRowid)) as SessionRow);
  }

  private resolveTurn(row: SessionRow): Turn | undefined {
    const { node_id, harness, model } = row;
    if (hostDenial(this.harnesses, row)) return;
    if (node_id === null) return this.options.turns[harness];
    const nodes = this.options.nodes;
    const node = nodes?.list().find(n => n.id === node_id);
    if (!nodes || !node?.online || !validNodeFolder(row.folder, node.platform) || !node.harnesses.includes(harness)) return;
    return (options, text, images) => {
      const run = nodes.turn(node_id, row.id, harness);
      // The remote process may start even if the first acknowledgement never arrives.
      options.onDispatching();
      return run(options, text, images);
    };
  }

  private pendingSeen = new Map<number, number>();
  private countsChanged = false;
  private pendingNotifications = new Map<number, number>();
  private sending = Promise.resolve();

  private publishReadState() {
    try {
      if (this.countsChanged) this.options.publish?.(unreadCounts(this.db));
      this.countsChanged = false;
    } catch (error) { console.error('Unread counts failed', error); }
    for (const [cursor, sessionId] of this.pendingSeen) {
      try {
        if (this.db.query('SELECT 1 FROM chat_replies WHERE cursor = ? AND session_id = ? AND seen = 1').get(cursor, sessionId))
          this.options.publish?.({type:'replySeen', cursor, sessionId});
        this.pendingSeen.delete(cursor);
      } catch (error) { console.error('Read receipt failed', error); }
    }
  }

  private notificationRetry?:ReturnType<typeof setTimeout>;

  private publishReplies(cursors: number[]) {
    this.publishReadState();
    // A later cursor must never overtake a failed or still delayed notification.
    const queuedAt = performance.now();
    this.sending = this.sending.then(async () => {
      for (const cursor of cursors) this.pendingNotifications.set(cursor, queuedAt);
      for (const [cursor, since] of this.pendingNotifications) {
        const item = unreadReply(this.db, cursor);
        if (item) await this.options.onEvent(this.get(SECRETARY_ID), {type:'secretary_reply', ...item}, undefined, since);
        this.pendingNotifications.delete(cursor);
      }
    }).catch(error => {
      console.error('Reply notification failed',error);
      if(error instanceof RangeError && error.message.includes('closed database')) return;
      if(!this.notificationRetry) {
        this.notificationRetry=setTimeout(()=>{
          this.notificationRetry=undefined;
          if(this.pendingNotifications.size) this.publishReplies([]);
        },1500);
        this.notificationRetry.unref?.();
      }
    });
  }

  private attach(row: SessionRow) {
    const baseMcp = this.options.mcpUrl ?? defaultMcpUrl;
    if (row.id === SECRETARY_ID || isSpecialist(row)) this.renewToken(row.id);
    const session = new Session(this.db, row, this.jobs, this.reports, this.facts, r => this.resolveTurn(r), (r, voice, restrictTools, compact) => {
      const role = this.mcpRole(r);
      // Reading Session.context must not change the active token or its scope.
      if (role === 'secretary' && restrictTools !== undefined) {
        this.restricted = restrictTools;
        // A delayed MCP request from a previous turn cannot act on a new turn.
        this.renewToken(r.id);
      }
      if (restrictTools !== undefined && role === 'specialist' && (r.node_id === null || r.harness === 'codex')) this.renewToken(r.id);
      const token = this.tokens.get(r.id);
      if (role === 'secretary') {
        const experimentalMode = !restrictTools && !voice && this.experimentalMode;
        const systemPrompt = voice ? VOICE_PROMPT : secretaryPrompt(this.intermediateReports, experimentalMode && !compact);
        return { mcpUrl: `${baseMcp}/${r.id}`, mcpToken: token, mcpRoot: this.folder, mcpRole: 'secretary', experimentalMode, systemPrompt };
      }
      if (role === 'specialist') return { mcpUrl: `${baseMcp}/${r.id}`, mcpToken: token, mcpRoot: this.folder, mcpRole: 'specialist', systemPrompt: r.node_id ? SPECIALIST_PROMPT : specialistPrompt(this.folder) };
      if (role === 'lead') {
        if (restrictTools !== undefined) this.renewToken(r.id);
        return { mcpRoot: this.folder, mcpRole: 'worker', mcpUrl: `${baseMcp}/${r.id}`, mcpToken: this.tokens.get(r.id), systemPrompt: GROUP_PROMPT };
      }
      if (role === 'recall' && restrictTools !== undefined) {
        this.renewToken(r.id);
        return { mcpRoot: this.folder, mcpRole: 'worker', mcpUrl: `${baseMcp}/${r.id}`, mcpToken: this.tokens.get(r.id), systemPrompt: FILE_OUTPUT };
      }
      return { mcpRoot: this.folder, mcpRole: 'worker', systemPrompt: FILE_OUTPUT };
    }, () => this.options.nodes?.list().some(node => node.id === row.node_id) ?? false, () => this.schedules.cancelled(row.id), this.switches,
    () => this.harnesses.includes('codex'), () => {
      const node = this.requireNode(row.node_id!);
      return node.online ? node.maxImages : undefined;
    },
    row.id!==SECRETARY_ID ? undefined : process.env.SECRETARY_FAST_VIRTUAL==='1' ? new DeviceActions() : this.options.devices,
    this.options.deviceAccess);
    this.all.set(session.id, session);
    session.onReplies = registered => {
      const cursors = [];
      for (const {cursor, sessionId, seen} of registered) {
        // Raw already received this event. Messenger needs its original cursor after confirmation.
        if (sessionId === SECRETARY_ID && this.experimentalMode) {
          const row = eventById(this.db,cursor);
          const event = row && parseEventRow(row);
          if (event && standardFinal(event)) this.options.onEvent(this.get(SECRETARY_ID),event,cursor);
        }
        if (seen) {
          this.pendingSeen.set(cursor, sessionId);
          if (sessionId===SECRETARY_ID) recordNotice(this.db,cursor,'suppressed');
        }
        else {
          this.countsChanged = true;
          if (sessionId === SECRETARY_ID) cursors.push(cursor);
        }
      }
      this.publishReplies(cursors);
    };
    session.onEvent((event, cursor) => {
      this.options.onEvent(session, event, cursor);
      if (event.type === 'status' || event.type === 'turn_changed') this.options.onChange();
    });
    session.onUsageLimit = ({ resetsAt, route, sourceId }, source, recipient) => {
      if (this.schedules.cancelled(session.id)) return;
      if (this.callTasks.report(session, source, usageLimitText(resetsAt))) return;
      const info = session.info;
      if (recipient) this.all.get(recipient)?.enqueueReport(reportText(info, usageLimitText(resetsAt)),
        undefined, false, sourceId ? {kind:'limit_notice',parent:sourceId} : undefined, undefined, returnRoute(route,recipient));
    };
    session.onComplete = (answer, source, reportId,returnVoice) => {
      const discard = () => this.reports.discard(reportId);
      if (this.schedules.cancelled(session.id)) return discard();
      if (this.callTasks.report(session, source, answer, discard)) return;
      if (reportId) this.reports.deliver(reportId,returnVoice);
    };
    return session;
  }
}
