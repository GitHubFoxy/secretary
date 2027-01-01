import { launchFailure, lifetime } from './retry';
import { enqueueVoice, resolveVoice } from './voice-operations';
import { pendingWithReceipts } from './message-receipts';
import { SECRETARY_ID } from './session-id';
import { assignmentDecision, continuationTask } from './assignment-watch';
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
export enum ReportRoute { Parent = 0, Secretary = 1, IndependentVoice = 2 }

export function reportRoute(delegated: boolean, independentVoice: boolean) {
  if (independentVoice) return ReportRoute.IndependentVoice;
  return delegated ? ReportRoute.Secretary : ReportRoute.Parent;
}

function priority(item: Message) {
  // Browser clarifications stay behind earlier chat messages, including uploads and an unaccepted launch.
  return item.jobUntil ? 3 : item.urgent ? 0 : item.mode === 'steer' && !item.ownerInput ? 1 : 2;
}

export type Message = { jobUntil?: number; assignmentTask?:number; isolated?: boolean; receivedAt?: number; stopReply?: boolean; ownerInput?: boolean; route: ReportRoute; plainMessage?: boolean; uncertain?: boolean; mode?: DeliveryMode; retrying?:boolean; id: number; callId?: string; clientMessageId?: string; text: string; images: Image[]; files: FileAttachment[]; urgent: boolean; voice: boolean; system?: boolean; delivering?: boolean; speechTarget?: SpeechTarget; callReport?: boolean };
export type Unsent = 'cancelled' | 'delivery_uncertain';

export type Selection = 'next' | 'resume' | 'retry' | { manual: Message };

const retryDelays = [2000, 10000];
const legacyInterrupted = -2;
const needsAction = -3;
const permanentFailure = -1;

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
      if (!row.in_flight && saved.launching) {
        const used = saved.launchCount ?? Math.max(0,row.launch_failures ?? 0) + 1;
        this.saveFailure(row.id,used,Date.now(),0,saved.failureKind ?? 'interrupted');
      }
      // Older versions persisted the counter but not the deadline.
      if (!saved.launching && !row.in_flight && saved.retryAt == null && row.launch_failures !== null && retryDelay(row.launch_failures) !== undefined) {
        this.saveFailure(row.id, row.launch_failures, Date.now());
      }
      return { stopReply:saved.stopReply===true, ownerInput:saved.ownerInput === true, route: reportRoute(saved.delegated === true, saved.independentVoice === true), plainMessage:saved.plainMessage, mode:saved.mode, assignmentTask:saved.assignmentTask, isolated: !saved.assignmentTask && saved.isolated === true, jobUntil:saved.jobUntil, receivedAt: saved.receivedAt, id: row.id, callId: saved.callId, callReport: saved.callReport === true, clientMessageId: row.clientMessageId ?? undefined, text: row.text, images: saved.images ?? saved, files: saved.files ?? [], urgent: row.urgent === 1, voice: row.voice === 1, system: saved.system === true, delivering: false };
    });
    this.items.sort((a,b) => priority(a) - priority(b));
    // In flight at load time means Secretary died after handing these to a harness: they must not be sent again.
    const inFlight = new Set(rows.filter(row => row.in_flight).map(row => row.id));
    // The isolated prompt only lives in this process. Never reconstruct it from history.
    this.drop(this.items.filter(item => inFlight.has(item.id) || item.isolated),
      item => inFlight.has(item.id) ? 'delivery_uncertain' : 'cancelled');
  }

  get newestId() { return this.items.reduce((max, item) => Math.max(max, item.id), 0); }
  private get available() { return this.items.filter(item => !item.uncertain); }
  get length() { return this.available.length; }
  private visible(item: Message) {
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
      SELECT launch_failures AS failures, json_extract(images,'$.launchCount') AS used,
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
          coalesce(json_extract(images,'$.launchCount'), max(0,coalesce(launch_failures,0))) used
          FROM pending_messages WHERE id=? AND in_flight=0`).get(item.id) as {route:string|null;used:number;kind:string|null;recovering:number|null}|null;
        if (!row || (row.route && row.route !== route) || row.used >= retryDelays.length + 1) return false;
        // A restart before the first dispatch still belongs to the original assignment.
        if (row.recovering || (row.kind && row.kind !== 'interrupted')) recovering = true;
        claims.push({id:item.id,count:row.used+1});
      }
      for (const c of claims) this.db.run(`UPDATE pending_messages SET images=json_set(
        CASE json_type(images) WHEN 'array' THEN json_object('images',json(images)) ELSE images END,
        '$.launchRoute', ?, '$.launching', 1, '$.launchCount', ?, '$.recovering', ?,
        '$.expiresAt', coalesce(json_extract(images,'$.expiresAt'),?)) WHERE id=?`,[route,c.count,Number(recovering),expiresAt ?? null,c.id]);
      return {recovering};
    })();
  }

  private retryInfo(item: Pick<Message,'id'>) {
    const row = this.db.query(`SELECT launch_failures attempts, json_extract(images,'$.retryAt') retryAt,
      json_extract(images,'$.expiresAt') expiresAt, json_extract(images,'$.failureKind') kind
      FROM pending_messages WHERE id=?`).get(item.id) as any;
    if (!row?.kind) return {};
    return { retry: { ...row,attempts:Math.max(0,row.attempts-1),automatic:!!retryDelay(row.attempts) } };
  }

  expiry(id: number) {
    return (this.db.query("SELECT json_extract(images,'$.expiresAt') AS at FROM pending_messages WHERE id=?").get(id) as {at:number}|null)?.at;
  }

  select(mode: Selection, queueId?: number) {
    const expired = this.items.filter(item => item.jobUntil && item.jobUntil <= Date.now() && !item.delivering && !item.uncertain);
    if (expired.length) this.drop(expired, 'cancelled');
    if (queueId && !expired.some(item => item.id === queueId)) return {items:this.available.filter(item => item.id === queueId),delay:0};
    if (typeof mode === 'object') return { items: [mode.manual], delay: 0 };
    const batch = this.peek();
    for (const item of batch) {
      const expires = this.expiry(item.id);
      if (expires && expires <= Date.now()) this.db.run('UPDATE pending_messages SET launch_failures=? WHERE id=?',[needsAction,item.id]);
    }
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
      UPDATE pending_messages SET launch_failures = ?, images = json_set(
        CASE json_type(images) WHEN 'array' THEN json_object('images', json(images)) ELSE images END,
        '$.failureKind', ?, '$.launching', 0, '$.retryAt', ?, '$.expiresAt', coalesce(json_extract(images,'$.expiresAt'), ?)
      ) WHERE id = ?
    `).run(failures, kind, delay === undefined ? retryAt || null : Math.max(now + delay, retryAt), now + lifetime, id);
  }

  // Urgent messages stand before ordinary ones, each group in arrival order.
  add(text: string, images: Image[], urgent: boolean, voice = false, speechTarget?: SpeechTarget, files: FileAttachment[] = [], { jobUntil, origin, isolated, ownerInput, route = ReportRoute.Parent, plainMessage, mode, system = false, callReport = false, commit, clientMessageId, callId }: { jobUntil?: number; origin?: Origin; isolated?: boolean; ownerInput?: boolean; route?: ReportRoute; plainMessage?: boolean; mode?: DeliveryMode; callId?: string; system?: boolean; callReport?: boolean; commit?: (id: number) => void; clientMessageId?: string } = {}) {
    const receivedAt = Date.now();
    // A previous Host discards isolated inputs at startup. It cannot safely run a protected continuation.
    let assignmentTask:number|undefined;
    const saved = this.db.transaction(() => {
      if (origin?.kind==='resume' || origin?.kind==='send')
        assignmentTask=continuationTask(this.db,origin.kind,origin.parent);
      const row = this.db.query('INSERT INTO pending_messages (session_id, urgent, text, images, voice, launch_failures) VALUES (?, ?, ?, ?, ?, 0)').run(this.sessionId, urgent ? 1 : 0, text, JSON.stringify({
        images, files, jobUntil, receivedAt, assignmentTask, isolated:assignmentTask ? true : isolated, ownerInput, plainMessage, system, callReport, callId, mode,
        delegated: route === ReportRoute.Secretary, independentVoice: route === ReportRoute.IndependentVoice,
      }), voice ? 1 : 0);
      if (origin?.kind==='resume' && origin.parent<0) {
        const rowRoot=this.db.query<{root:number},[number,number]>(
          'SELECT root FROM assignment_watch WHERE step=? AND owner=?').get(origin.parent,this.sessionId);
        if (!rowRoot) throw Error('Нет поручения для восстановления');
        origin={kind:'resume',parent:rowRoot.root};
      }
      if (origin) track(this.db, Number(row.lastInsertRowid), this.sessionId, receivedAt, origin);
      commit?.(Number(row.lastInsertRowid));
      if (clientMessageId) enqueueVoice(this.db, this.sessionId, clientMessageId);
      return row;
    })();
    const item: Message = { assignmentTask, jobUntil, isolated, ownerInput, route, plainMessage, mode, receivedAt, id: Number(saved.lastInsertRowid), callId, clientMessageId, text, images, files, urgent, voice, speechTarget, system, callReport, delivering: false };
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
    this.db.query("UPDATE pending_messages SET urgent = 1, launch_failures = 0, images = json_remove(images, '$.retryAt', '$.expiresAt', '$.launchCount', '$.launching', '$.failureKind') WHERE id = ?").run(item.id);
    item.urgent = true;
    this.items.sort((a, b) => priority(a) - priority(b) || a.id - b.id);
    return item;
  }

  isolate(item: Message) {
    this.db.query("UPDATE pending_messages SET images = json_set(images, '$.isolated', json('true')) WHERE id = ?").run(item.id);
    item.isolated = true;
  }

  peek() {
    const available = this.available;
    const first = available[0];
    if (first?.jobUntil) {
      return available.filter(item => item.jobUntil && item.route === first.route);
    }
    if (!first?.urgent || first.images.length || first.isolated || first.callReport) {
      // A clarification received during launch belongs after the still-unaccepted task.
      if (first?.mode === 'steer') {
        const retry = available.find(item => item.id < first.id && retryDelay(this.launchState(item).failures) !== undefined);
        if (retry) return [retry];
      }
      return available.slice(0, 1);
    }
    // A single answer goes to TTS for the whole batch. Keep text (including reports) separate.
    const boundary = available.findIndex(item =>
      item.route !== first.route || item.images.length || item.isolated || item.callReport || !item.urgent || item.voice !== first.voice || item.callId !== first.callId);
    return available.slice(0, boundary < 0 ? available.length : boundary);
  }

  // Only candidates already offered to the live turn may use its steering channel.
  // A ready urgent message blocks clarifications, while a paused one does not. An older
  // non-urgent report left from another turn is skipped, but an earlier ordinary, urgent
  // or delegated steer message still keeps clarifications behind it.
  peekWaiting(waiting: ReadonlySet<Message>) {
    let blocked = false;
    for (const item of this.available) {
      if (item.urgent && !canLaunch(item, this.launchState(item).failures, 'next')) continue;
      if (waiting.has(item)) return blocked || item.urgent ? undefined : item;
      const oldReport = !item.urgent && item.mode === 'steer' && !item.ownerInput && !item.plainMessage;
      if (!oldReport) blocked = true;
    }
  }

  notSent(item: Message) {
    this.db.query('UPDATE pending_messages SET in_flight = 0 WHERE id = ?').run(item.id);
    this.release([item]);
  }

  status(id: number) {
    const item = this.items.find(m => m.id === id);
    if (item?.uncertain) return 'uncertain';
    if (item) return item.delivering ? 'dispatching' : 'queued';
    for (const row of eventRows(this.db, this.sessionId, { order: 'desc' })) {
      const event = parseEventRow(row);
      if (event?.queueId !== id) continue;
      if (event?.type === 'user') return 'accepted';
      if (event?.type === 'delivery_uncertain') return 'uncertain';
      if (event?.type === 'cancelled') return 'cancelled';
      return;
    }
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

  uncertain(item: Message) {
    try {
      this.drop([item], 'delivery_uncertain');
    } catch (error) {
      // Keep the durable in_flight marker for startup recovery. Never dispatch this row again.
      item.uncertain = true;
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
    const events = live.map(item => ({ ...eventOf(item), ...(item.isolated && {summaryPilot:true}), plainMessage:item.plainMessage, mode:item.mode, queueId: item.id, clientMessageId: item.clientMessageId }));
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
