import { launchFailure, lifetime } from './retry';
import { enqueueVoice, resolveVoice } from './voice-operations';
import { pendingWithReceipts } from './message-receipts';
import { SECRETARY_ID } from './session-id';
import { assignmentDecision, canDispatch, continuationTask, steerParent } from './assignment-watch';
import { attest, track, type Origin } from './commitments';
import type { Database } from 'bun:sqlite';
import { ownerQueue, chatReport } from './chat';
import { writeEvent } from './database';
import { eventRows, parseEventRow } from './event-archive';
import type { Image } from './images';
import type { FileAttachment } from './files';

export type SpeechTarget = ((message: object) => void) & {localReply?:(text:string)=>void; signal?: AbortSignal; owner?: (message: object) => void};
export type DeliveryMode = 'follow_up' | 'steer' | 'interrupt';

// Stored in the existing delegated columns of active_turns and schedules.
export enum ReportRoute { Parent = 0, Secretary = 1, IndependentVoice = 2, Owner = 3, PrivateWorker = 4, PrivateExecutor = 5 }

// A private assignment can go through a group lead. Each hop must return
// to the initiating context, including when the recipient is already idle.
export function childRoute(route: ReportRoute) {
  if (route === ReportRoute.Owner) return ReportRoute.PrivateWorker;
  if (route === ReportRoute.PrivateWorker) return ReportRoute.PrivateExecutor;
  if (route === ReportRoute.PrivateExecutor) throw Error('Исполнитель не может делегировать');
  return route;
}

export function returnRoute(route: ReportRoute, recipient: number) {
  if (recipient === SECRETARY_ID) return ReportRoute.Parent;
  if (route === ReportRoute.PrivateExecutor) return ReportRoute.PrivateWorker;
  if (route === ReportRoute.PrivateWorker) return ReportRoute.Owner;
  return route;
}

export function personalRoute(route?:ReportRoute) {
  // Separate from both direct chat (1) and ordinary assignments (0).
  if (route === ReportRoute.PrivateWorker || route === ReportRoute.PrivateExecutor) return route;
  return route === ReportRoute.Owner || route === ReportRoute.IndependentVoice;
}

export function reportRoute(delegated: boolean, independentVoice: boolean) {
  if (independentVoice) return ReportRoute.IndependentVoice;
  return delegated ? ReportRoute.Secretary : ReportRoute.Parent;
}

function fromOwner(item: Message) {
  // Older chat uploads had no ownerInput flag. Delegation cannot supply attachments.
  return !!(item.ownerPriority || item.ownerInput || (item.plainMessage && (item.images.length || item.files.length)));
}

function priority(item: Message) {
  if (item.urgent) return 0;
  if (fromOwner(item)) return 1;
  if (item.jobUntil) return 5;
  if (item.mode === 'steer') return item.plainMessage ? 2 : 4;
  return 3;
}

export type Message = { jobUntil?: number; assignmentTask?:number; stopReply?:boolean; isolated?: boolean; receivedAt?: number; ownerPriority?: boolean; ownerInput?: boolean; route: ReportRoute; plainMessage?: boolean; uncertain?: boolean; mode?: DeliveryMode; retrying?:boolean; id: number; callId?: string; clientMessageId?: string; text: string; images: Image[]; files: FileAttachment[]; urgent: boolean; voice: boolean; system?: boolean; delivering?: boolean; speechTarget?: SpeechTarget; callReport?: boolean };
export type Unsent = 'cancelled' | 'delivery_uncertain';

export type Selection = 'next' | 'resume' | 'retry' | { manual: Message };

const retryDelays = [2000, 10000];
const legacyInterrupted = -2;
const needsAction = -3;
const permanentFailure = -1;

// An older Host must leave a verified continuation parked, even before its
// first launch. It understands needsAction, but cannot validate updateTicket.
const failuresSql = "coalesce(json_extract(images,'$.updateFailures'),launch_failures)";
const legacyFailures = `CASE WHEN json_extract(images,'$.updateTicket') IS NULL THEN ?1 ELSE ${needsAction} END`;
const failureEnvelope = `CASE WHEN json_type(images)='array' THEN json_object('images',json(images))
          WHEN json_extract(images,'$.updateTicket') IS NOT NULL THEN json_set(images,'$.updateFailures',?1)
          ELSE images END`;
const launchingPath = "CASE WHEN json_extract(images,'$.updateTicket') IS NULL THEN '$.launching' ELSE '$.updateLaunching' END";

function retryDelay(failures: number | null) {
  return failures !== null && failures > 0 ? retryDelays[failures - 1] : undefined;
}

function canLaunch(item: Message, failures: number | null, mode: Selection) {
  if (item.jobUntil && failures !== 0) return retryDelay(failures ?? -1) !== undefined;
  if (mode === 'retry' || (failures ?? 0) > 0) return retryDelay(failures) !== undefined;
  if (failures === legacyInterrupted || failures === needsAction) return false;
  return !failures || !item.urgent || mode === 'resume';
}

// The messages of one Session that the client got a confirmation for but that are not in history yet.
// A message waits here, may go in flight to a harness, and leaves exactly once: as a `user` event when the harness
// accepted it, as `cancelled` when the harness never saw it, or as `delivery_uncertain` when it may have.
// The row leaves pending_messages in the same transaction that writes the event, so a crash can't keep both or neither.
export class MessageQueue {
  private items: Message[];
  private awaitingVerification = new Set<number>();

  releaseVerified(id:number) {
    return this.awaitingVerification.delete(id);
  }

  constructor(private db: Database, private sessionId: number, private publish: (event: object, cursor?: number) => void, interruptedOnHost = false) {
    // A legacy interrupted queue has no receipt proving why launch stopped.
    if (interruptedOnHost) {
      db.query('UPDATE pending_messages SET launch_failures = ? WHERE session_id = ? AND launch_failures IS NULL').run(legacyInterrupted, sessionId);
    }
    const rows = db.query(`
      SELECT * FROM ${pendingWithReceipts} p
      WHERE p.session_id = ? ORDER BY p.urgent DESC, p.id
    `).all(sessionId) as { id: number; clientMessageId: string | null; urgent: number; text: string; images: string; in_flight: number; voice: number; launch_failures: number | null }[];
    this.items = rows.map(row => {
      const saved = JSON.parse(row.images);
      // A rollback invalidates the receipt, not the queued ID. In-flight rows
      // still follow the ordinary uncertain-delivery path.
      if (!row.in_flight && saved.updateTicket &&
          db.query('SELECT 1 FROM release_wait WHERE ticket=? AND verified=0').get(saved.updateTicket))
        this.awaitingVerification.add(row.id);
      if (saved.updateTicket) {
        saved.launching = saved.updateLaunching ?? saved.launching;
        row.launch_failures = saved.updateFailures ?? row.launch_failures;
      }
      if (!row.in_flight && saved.launching) {
        const used = saved.launchCount ?? Math.max(0,row.launch_failures ?? 0) + 1;
        this.saveFailure(row.id,used,Date.now(),0,saved.failureKind ?? 'interrupted');
      }
      // Older versions persisted the counter but not the deadline.
      if (!saved.launching && !row.in_flight && saved.retryAt == null && row.launch_failures !== null && retryDelay(row.launch_failures) !== undefined) {
        this.saveFailure(row.id, row.launch_failures, Date.now());
      }
      const route = saved.privateRoute ?? (saved.ownerRoute === true
        ? ReportRoute.Owner : reportRoute(saved.delegated === true, saved.independentVoice === true));
      const item: Message = { assignmentTask:saved.assignmentTask, stopReply:saved.stopReply===true, ownerPriority:saved.ownerPriority === true, ownerInput:saved.ownerInput === true, route, plainMessage:saved.plainMessage, mode:saved.mode, isolated: !saved.assignmentTask && saved.isolated === true, jobUntil:saved.jobUntil, receivedAt: saved.receivedAt, id: row.id, callId: saved.callId, callReport: saved.callReport === true, clientMessageId: row.clientMessageId ?? undefined, text: row.text, images: saved.images ?? saved, files: saved.files ?? [], urgent: row.urgent === 1, voice: row.voice === 1, system: saved.system === true, delivering: false };
      // Legacy immediate sends can be non-urgent when the session was idle.
      // No provenance means no permission to forward, even for an old array payload.
      const ambiguous = saved.ownerRoute == null && (item.urgent || !item.plainMessage || !item.mode);
      if (sessionId !== SECRETARY_ID && item.route === ReportRoute.Parent && (fromOwner(item) || ambiguous))
        item.route = ReportRoute.Owner;
      return item;
    });
    this.items.sort((a,b) => priority(a) - priority(b));
    // In flight at load time means Secretary died after handing these to a harness: they must not be sent again.
    const inFlight = new Set(rows.filter(row => row.in_flight).map(row => row.id));
    // The isolated prompt only lives in this process. Never reconstruct it from history.
    this.drop(this.items.filter(item => inFlight.has(item.id) || item.isolated),
      item => inFlight.has(item.id) ? 'delivery_uncertain' : 'cancelled');
  }

  get newestId() { return this.items.reduce((max, item) => Math.max(max, item.id), 0); }
  private get available() { return this.items.filter(item => !item.uncertain && !this.awaitingVerification.has(item.id)); }
  get length() { return this.available.length; }
  private visible(item: Message) {
    if (this.awaitingVerification.has(item.id)) return false;
    return !item.system || this.launchState(item).failures !== 0;
  }

  list(clean = false) {
    const items = clean ? ownerQueue(this.items) : this.items;
    return items.filter(item => this.visible(item)).map(({ speechTarget, callReport, route, isolated, delivering, ...item }) =>
      ({...item, ...this.retryInfo(item), ...chatReport(item, item.text), delivering:delivering === true, ...(item.system ? {text:'Продолжить прерванную работу'} : {})}));
  }

  retrying(batch: Message[]) {
    for (const item of this.items) {
      if (batch.includes(item)) item.retrying = true;
      else delete item.retrying;
    }
    this.publishQueue();
  }
  has(item: Message) { return this.items.includes(item); }

  // The active turn's messages stay durable in pending_messages until the harness accepts them, but they are
  // already being delivered rather than waiting for the current answer.
  begin(batch: Message[]) {
    let changed = false;
    for (const item of batch) if (this.items.includes(item) && !item.delivering) { item.delivering = true; changed = true; }
    if (changed) this.publishQueue();
  }

  // The flag follows only this pending input through a restart or launch retry.
  stopReply(item: Message) {
    this.db.run("UPDATE pending_messages SET images=json_set(images,'$.stopReply',json('true')) WHERE id=? AND session_id=?", [item.id,this.sessionId]);
  }

  release(batch: Message[]) {
    let changed = false;
    for (const item of batch) if (this.items.includes(item) && item.delivering) { item.delivering = false; changed = true; }
    if (changed) this.publishQueue();
  }

  private launchState(item: Message) {
    return this.db.query(`
      SELECT ${failuresSql} AS failures, json_extract(images,'$.launchCount') AS used,
        json_extract(images, '$.retryAt') AS retryAt
      FROM pending_messages WHERE id = ?
    `).get(item.id) as { failures: number | null; used:number|null; retryAt: number | null };
  }

  // Count every launch, including a process lost before its first dispatch callback.
  claim(batch: Message[], route: string, expiresAt?:number) {
    return this.db.transaction(() => {
      let recovering = false;
      const claims: {id:number;count:number}[] = [];
      for (const item of batch) {
        const row = this.db.query(`SELECT json_extract(images,'$.launchRoute') route,
          json_extract(images,'$.failureKind') kind, json_extract(images,'$.recovering') recovering,
          coalesce(json_extract(images,'$.launchCount'), max(0,coalesce(${failuresSql},0))) used
          FROM pending_messages WHERE id=? AND in_flight=0`).get(item.id) as {route:string|null;used:number;kind:string|null;recovering:number|null}|null;
        if (!row || (row.route && row.route !== route) || row.used >= retryDelays.length + 1) return false;
        // A restart before the first dispatch still belongs to the original assignment.
        if (row.recovering || (row.kind && row.kind !== 'interrupted')) recovering = true;
        claims.push({id:item.id,count:row.used+1});
      }
      for (const c of claims) this.db.run(`UPDATE pending_messages SET images=json_set(
        CASE json_type(images) WHEN 'array' THEN json_object('images',json(images)) ELSE images END,
        '$.launchRoute', ?, ${launchingPath}, 1, '$.launchCount', ?, '$.recovering', ?,
        '$.expiresAt', coalesce(json_extract(images,'$.expiresAt'),?)) WHERE id=?`,[route,c.count,Number(recovering),expiresAt ?? null,c.id]);
      return {recovering};
    })();
  }

  private retryInfo(item: Pick<Message,'id'>) {
    const row = this.db.query(`SELECT ${failuresSql} attempts, json_extract(images,'$.retryAt') retryAt,
      json_extract(images,'$.expiresAt') expiresAt, json_extract(images,'$.failureKind') kind
      FROM pending_messages WHERE id=? AND ${failuresSql} <> 0`).get(item.id) as any;
    if (!row?.kind) return {};
    return { retry: { ...row,attempts:Math.max(0,row.attempts-1),automatic:!!retryDelay(row.attempts) } };
  }

  expiry(id: number) {
    return (this.db.query("SELECT json_extract(images,'$.expiresAt') AS at FROM pending_messages WHERE id=?").get(id) as {at:number}|null)?.at;
  }

  select(mode: Selection, queueId?: number) {
    const expired = this.items.filter(item => item.jobUntil && item.jobUntil <= Date.now() && !item.delivering && !item.uncertain);
    if (expired.length) this.drop(expired, 'cancelled');
    const selected = queueId && !expired.some(item => item.id === queueId);
    if (!selected && typeof mode === 'object') return { items: [mode.manual], delay: 0 };
    const batch = selected ? this.available.filter(item => item.id === queueId) : this.peek();
    for (const item of batch) {
      const expires = this.expiry(item.id);
      if (expires != null && expires <= Date.now()) {
        this.db.run(`UPDATE pending_messages SET launch_failures=${legacyFailures},
          images=json_remove(${failureEnvelope}, '$.retryAt') WHERE id=?`, [needsAction,item.id]);
        if (selected) return {items:[],delay:0};
      }
    }
    if (selected) return {items:batch,delay:0};
    const eligible = batch.map(item => ({ item, ...this.launchState(item) }))
      .filter(({ item, failures }) => canLaunch(item, failures, mode));
    // Never combine a one-shot recovery instruction with a new owner turn.
    const group = eligible[0]?.item.system ? eligible.slice(0, 1) : eligible.filter(entry => !entry.item.system);
    const deadline = group.reduce((latest, entry) => Math.max(latest, Math.min(entry.retryAt ?? 0, this.expiry(entry.item.id) ?? Infinity)), 0);
    return { items: group.map(entry => entry.item), delay: Math.max(0, deadline - Date.now()) };
  }

  interruptedLaunch(item: Message) {
    const attempts = this.launchState(item).used;
    if (!attempts || retryDelay(attempts) === undefined) return false;
    this.saveFailure(item.id,attempts,Date.now(),0,'interrupted');
    return true;
  }

  recordFailure(batch: Message[], error?: unknown) {
    const {transient, retryAt, kind} = launchFailure(error);
    this.db.transaction(() => {
      const now = Date.now();
      for (const item of batch) {
        const {failures, used} = this.launchState(item);
        const attempts = transient ? Math.max(used ?? 0, (failures ?? 0) + 1) : kind === 'unknown' ? permanentFailure : needsAction;
        this.saveFailure(item.id, attempts, now, retryAt,kind);
      }
    })();
  }

  private saveFailure(id: number, failures: number, now: number, retryAt = 0, kind='temporary') {
    const delay = kind === 'interrupted' && failures === 1 ? 0 : retryDelay(failures);
    // Older rows stored the image array directly instead of a message envelope.
    this.db.query(`
      UPDATE pending_messages SET launch_failures = ${legacyFailures},
        images = json_set(${failureEnvelope},
        '$.failureKind', ?, ${launchingPath}, 0, '$.retryAt', ?, '$.expiresAt', coalesce(json_extract(images,'$.expiresAt'), ?)
      ) WHERE id = ?
    `).run(failures, kind, delay === undefined ? retryAt || null : Math.max(now + delay, retryAt), now + lifetime, id);
  }

  // Urgent messages stand before ordinary ones, each group in arrival order.
  add(text: string, images: Image[], urgent: boolean, voice = false, speechTarget?: SpeechTarget, files: FileAttachment[] = [], { jobUntil, origin, isolated, ownerPriority, ownerInput, route = ReportRoute.Parent, plainMessage, mode, system = false, callReport = false, commit, clientMessageId, callId }: { jobUntil?: number; origin?: Origin; isolated?: boolean; ownerPriority?: boolean; ownerInput?: boolean; route?: ReportRoute; plainMessage?: boolean; mode?: DeliveryMode; callId?: string; system?: boolean; callReport?: boolean; commit?: (id: number) => void; clientMessageId?: string } = {}) {
    const receivedAt = Date.now();
    // A previous Host discards isolated inputs at startup. It cannot safely run a protected continuation.
    let assignmentTask:number|undefined;
    const saved = this.db.transaction(() => {
      if (origin?.kind==='send' && mode==='steer')
        origin={kind:'send',parent:steerParent(this.db,origin.parent,this.sessionId)};
      if (origin?.kind==='resume' || origin?.kind==='send')
        assignmentTask=continuationTask(this.db,origin.kind,origin.parent);
      if (origin?.kind==='report' && this.sessionId===SECRETARY_ID)
        assignmentTask=this.db.query<{task:number},[string]>(`
          SELECT w.task FROM request_steps source JOIN assignment_watch w ON w.step=source.id
          WHERE source.report=?`).get(origin.report)?.task;
      const row = this.db.query('INSERT INTO pending_messages (session_id, urgent, text, images, voice, launch_failures) VALUES (?, ?, ?, ?, ?, 0)').run(this.sessionId, urgent ? 1 : 0, text, JSON.stringify({
        images, files, jobUntil, receivedAt, assignmentTask, isolated:assignmentTask ? true : isolated, ownerPriority, ownerInput, plainMessage, system, callReport, callId, mode,
        privateRoute: route === ReportRoute.PrivateWorker || route === ReportRoute.PrivateExecutor ? route : undefined,
        ownerRoute: route === ReportRoute.Owner, delegated: route === ReportRoute.Secretary, independentVoice: route === ReportRoute.IndependentVoice,
      }), voice ? 1 : 0);
      if (origin?.kind==='resume' && origin.parent<0) {
        const rowRoot=this.db.query<{root:number},[number,number]>(
          'SELECT root FROM assignment_watch WHERE step=? AND owner=?').get(origin.parent,this.sessionId);
        if (!rowRoot) throw Error('Нет поручения для восстановления');
        origin={kind:'resume',parent:rowRoot.root};
      }
      if (origin) track(this.db, Number(row.lastInsertRowid), this.sessionId, receivedAt, origin);
      commit?.(Number(row.lastInsertRowid));
      if (origin?.kind==='resume') this.db.run(`UPDATE pending_messages SET launch_failures=?,
        images=json_set(images,'$.updateFailures',0) WHERE id=? AND json_extract(images,'$.updateTicket') IS NOT NULL`,
        [needsAction,Number(row.lastInsertRowid)]);
      if (clientMessageId) enqueueVoice(this.db, this.sessionId, clientMessageId);
      return row;
    })();
    const item: Message = { assignmentTask, jobUntil, isolated, ownerPriority, ownerInput, route, plainMessage, mode, receivedAt, id: Number(saved.lastInsertRowid), callId, clientMessageId, text, images, files, urgent, voice, speechTarget, system, callReport, delivering: false };
    const before = this.items.findIndex(m => priority(m) > priority(item));
    this.items.splice(before < 0 ? this.items.length : before, 0, item);
    return item;
  }

  private waiting(id: unknown, active: Message[]) {
    const item = this.items.find(item => item.id === id && this.visible(item) && !item.uncertain && !item.delivering && !active.includes(item));
    if (!item) throw new Error('Сообщение уже отправляется или отсутствует в очереди');
    return item;
  }

  cancel(id: unknown, active: Message[]) {
    this.resolve([this.waiting(id, active)], item => ({ type: 'cancelled', byOwner: true, text: item.text, images: item.images, files: item.files }));
  }

  promote(id: unknown, active: Message[], interrupted: boolean) {
    const item = this.waiting(id, active);
    if (item.jobUntil) return;
    const state = this.launchState(item);
    if (item.retrying || (state.retryAt && state.retryAt > Date.now())) return;
    // A delayed retry click must not reorder a new turn or reset its retry deadline.
    if (item.mode && (!interrupted || item.retrying)) return;
    this.db.query(`UPDATE pending_messages SET urgent = 1, launch_failures=${legacyFailures},
      images=json_remove(${failureEnvelope}, '$.retryAt', '$.expiresAt', '$.launchCount', ${launchingPath}, '$.failureKind')
      WHERE id=?`).run(0,item.id);
    item.urgent = true;
    this.items.sort((a, b) => priority(a) - priority(b) || a.id - b.id);
    return item;
  }

  isolate(item: Message) {
    this.db.query("UPDATE pending_messages SET images = json_set(images, '$.isolated', json('true')) WHERE id = ?").run(item.id);
    item.isolated = true;
  }

  precedes(item: Message) {
    const first = this.peek()[0];
    return first && priority(first) < priority(item);
  }

  peek() {
    const available = this.available;
    const first = available[0];
    if (first?.jobUntil) {
      return available.filter(item => item.jobUntil && item.route === first.route);
    }
    if (!first?.urgent || first.assignmentTask || first.images.length || first.isolated || first.callReport) {
      // A clarification received during launch belongs after the still-unaccepted task.
      if (first?.mode === 'steer') {
        const delegated = first.plainMessage && !fromOwner(first);
        const retry = available.find(item => item.id < first.id &&
          (priority(item) <= priority(first) || (delegated && item.plainMessage)) &&
          retryDelay(this.launchState(item).failures) !== undefined);
        if (retry) return [retry];
      }
      return available.slice(0, 1);
    }
    // A single answer goes to TTS for the whole batch. Keep text (including reports) separate.
    const boundary = available.findIndex(item =>
      item.assignmentTask || item.route !== first.route || item.images.length || item.isolated || item.callReport || !item.urgent || item.voice !== first.voice || item.callId !== first.callId);
    return available.slice(0, boundary < 0 ? available.length : boundary);
  }

  // Explicit follow-ups wait for a new turn. They do not occupy the live channel.
  // The live channel may carry evidence for its own request, never a new assignment.
  // A new Owner input changes the source for future delegations, but earlier roots still belong to this turn.
  canSteer(item: Message, turn?: number) {
    if (!item.assignmentTask) return true;
    if (this.sessionId !== SECRETARY_ID || !turn || item.mode !== 'steer' ||
        item.plainMessage || item.system || item.callReport || item.isolated || item.voice || item.callId) return false;
    return canDispatch(this.db, this.sessionId, item.assignmentTask, item.id) &&
      !!this.db.query(`SELECT 1 FROM assignment_watch w
        JOIN request_steps root ON root.id=w.root AND root.session=? AND root.turn_id=?
        JOIN request_steps child ON child.id=w.step AND child.session=w.owner
        JOIN request_steps receipt ON receipt.parent=child.id AND receipt.session=root.session
        WHERE w.task=? AND root.state='accepted' AND root.kind='request'
          AND receipt.id=? AND receipt.kind='report' AND receipt.state='queued'`)
        .get(this.sessionId, turn, item.assignmentTask, item.id);
  }

  peekWaiting(waiting: ReadonlySet<Message>, route: ReportRoute) {
    for (const item of this.available) {
      if (item.urgent && !canLaunch(item, this.launchState(item).failures, 'next')) continue;
      if (waiting.has(item) && !item.urgent) return item;
      // A private input keeps its position for the next turn, outside this live channel.
      if (!item.urgent && item.route === ReportRoute.Owner && route !== ReportRoute.Owner) continue;
      if (item.urgent || fromOwner(item) || (item.plainMessage && item.mode === 'steer')) return;
    }
  }

  // Keep individual receipts even when one steer carries several background reports.
  steerBatch(first: Message, waiting: ReadonlySet<Message>) {
    if (first.assignmentTask || first.plainMessage || first.callReport) return [first];
    const batch = [first];
    let length = first.text.length;
    for (const item of this.available) {
      if (item.id <= first.id || !waiting.has(item)) continue;
      length += item.text.length + 2;
      if (item.assignmentTask || item.plainMessage || item.callReport || item.route !== first.route || length > 32000) break;
      batch.push(item);
    }
    return batch;
  }

  notSent(batch: Message[]) {
    this.db.transaction(() => {
      for (const item of batch) this.db.query('UPDATE pending_messages SET in_flight = 0 WHERE id = ?').run(item.id);
    })();
    this.release(batch);
  }

  private latestReceipt(id: number) {
    for (const row of eventRows(this.db, this.sessionId, { order: 'desc' })) {
      const event = parseEventRow(row);
      if (event?.queueId === id) return { event, cursor: row.rowid };
    }
  }

  status(id: number) {
    const item = this.items.find(m => m.id === id);
    if (item?.uncertain) return 'uncertain';
    if (item) return item.delivering ? 'dispatching' : 'queued';
    const type = this.latestReceipt(id)?.event.type;
    if (type === 'user' || type === 'steer_accepted') return 'accepted';
    if (type === 'delivery_uncertain') return 'uncertain';
    if (type === 'cancelled') return 'cancelled';
  }

  inFlight(batch: Message[]) {
    if (batch.some(item => item.jobUntil && item.jobUntil <= Date.now())) throw Error('Срок продолжения истёк');
    this.db.transaction(() => { for (const item of batch) this.db.query('UPDATE pending_messages SET in_flight = 1 WHERE id = ?').run(item.id); })();
  }

  accept(batch: Message[], commit: () => void, turnId = batch[0]?.id, review=false) {
    this.resolve(batch, item => ({ ...(review && {summaryPilot:true}), savedAt:item.receivedAt, type: item.jobUntil ? 'job_completed' : item.system ? 'system' : 'user', callId: item.callId, cascade: item.callId ? true : undefined, message: { role: 'user', content: item.text }, images: item.images, files: item.files }), { commit, turnId, review });
  }

  drop(batch: Message[], outcome: Unsent | ((item: Message) => Unsent), afterCommit?: (() => void)[]) {
    const outcomeOf = typeof outcome === 'function' ? outcome : () => outcome;
    return this.resolve(batch, item => ({ type: item.system ? 'system' : outcomeOf(item), text: item.text, images: item.images, files: item.files }), { afterCommit });
  }

  // A late protocol ACK proves receipt, not execution. Keep the original cursor
  // and do not replay a user input through routing, learning or consent.
  confirmLateSteer(item: Message) {
    if (!(item.ownerInput || item.ownerPriority) || !item.clientMessageId || item.mode !== 'steer' || item.isolated) return;
    const original = this.db.transaction(() => {
      const receipt = this.latestReceipt(item.id);
      if (!receipt) return;
      const { event } = receipt;
      if (event.type !== 'delivery_uncertain' || event.clientMessageId !== item.clientMessageId ||
          !this.db.query('SELECT 1 FROM message_receipts WHERE session_id=? AND id=? AND pending_id=?')
            .get(this.sessionId,item.clientMessageId,item.id)) return;
      writeEvent(this.db,this.sessionId,{type:'steer_accepted',queueId:item.id,clientMessageId:item.clientMessageId});
      return receipt;
    })();
    if (original) this.publish(original.event,original.cursor);
  }

  uncertain(batch: Message[]) {
    try {
      this.drop(batch, 'delivery_uncertain');
    } catch (error) {
      // Keep the durable in_flight marker for startup recovery. Never dispatch this row again.
      for (const item of batch) item.uncertain = true;
      console.error('Cannot persist uncertain delivery', error);
      this.publishQueue();
    }
  }

  dropAll(outcome: (item: Message) => Unsent, afterCommit: (() => void)[]) {
    this.drop(this.items, item => item.uncertain ? 'delivery_uncertain' : outcome(item), afterCommit);
  }

  // The Session is being deleted together with its history: no events.
  discard() {
    this.db.query('DELETE FROM pending_messages WHERE session_id = ?').run(this.sessionId);
    this.items = [];
  }

  private resolve(batch: Message[], eventOf: (item: Message) => object, { commit, afterCommit, turnId, review }: { review?:boolean; turnId?:number; commit?: () => void; afterCommit?: (() => void)[] } = {}) {
    const live = batch.filter(item => this.items.includes(item));
    if (!live.length) return 0;
    const events = live.map(item => ({ ...eventOf(item), ...(this.sessionId !== SECRETARY_ID && {personalChat:personalRoute(item.route)}), ...(item.isolated && {summaryPilot:true}), plainMessage:item.plainMessage, mode:item.mode, queueId: item.id, clientMessageId: item.clientMessageId }));
    const time = new Date().toISOString();
    const cursors: number[] = [];
    this.db.transaction(() => {
      live.forEach((item, i) => {
        if (item.clientMessageId) {
          const {type} = events[i] as {type:string};
          resolveVoice(this.db, this.sessionId, item.clientMessageId, type);
        }
        cursors.push(writeEvent(this.db, this.sessionId, events[i], time));
        if (item.isolated && !review) this.db.run('DELETE FROM request_steps WHERE id=?',[item.id]);
        else {
          if (turnId && item.ownerInput && this.sessionId===SECRETARY_ID) {
            attest(this.db,item.text,cursors[i],item.id);
            assignmentDecision(this.db,item.text);
          }
          const type = (events[i] as {type:string}).type;
          this.db.run('UPDATE request_steps SET input=?,turn_id=?,state=? WHERE id=?',
            [cursors[i],turnId ?? null,turnId ? 'accepted' : type==='cancelled' ? 'cancelled' : 'unknown',item.id]);
        }
        this.db.query('DELETE FROM pending_messages WHERE id = ?').run(item.id);
      });
      commit?.();
    })();
    const apply = () => {
      this.items = this.items.filter(item => !live.includes(item));
      events.forEach((event, i) => this.publish(event, cursors[i]));
      this.publishQueue();
    };
    if (afterCommit) afterCommit.push(apply);
    else apply();
    return live.length;
  }

  publishQueue() { this.publish({ type: 'queue', items: this.list() }); }
}
