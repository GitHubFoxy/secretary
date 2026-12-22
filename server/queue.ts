import type { Database } from 'bun:sqlite';
import { chatReport } from './chat';
import { writeEvent } from './database';
import type { Image } from './images';
import type { FileAttachment } from './files';

export type SpeechTarget = ((message: object) => void) & {signal?: AbortSignal; owner?: (message: object) => void};
export type Message = { plainMessage?: boolean; retrying?:boolean; id: number; callId?: string; clientMessageId?: string; text: string; images: Image[]; files: FileAttachment[]; urgent: boolean; voice: boolean; system?: boolean; delivering?: boolean; speechTarget?: SpeechTarget; callReport?: boolean };
export type Unsent = 'cancelled' | 'delivery_uncertain';

// The messages of one Session that the client got a confirmation for but that are not in history yet.
// A message waits here, may go in flight to a harness, and leaves exactly once: as a `user` event when the harness
// accepted it, as `cancelled` when the harness never saw it, or as `delivery_uncertain` when it may have.
// The row leaves pending_messages in the same transaction that writes the event, so a crash can't keep both or neither.
export class MessageQueue {
  private items: Message[];

  constructor(private db: Database, private sessionId: number, private publish: (event: object, cursor?: number) => void) {
    const rows = db.query(`
      SELECT p.id, p.urgent, p.text, p.images, p.in_flight, p.voice, r.id AS clientMessageId
      FROM pending_messages p LEFT JOIN message_receipts r ON r.session_id = p.session_id AND r.pending_id = p.id
      WHERE p.session_id = ? ORDER BY p.urgent DESC, p.id
    `).all(sessionId) as { id: number; clientMessageId: string | null; urgent: number; text: string; images: string; in_flight: number; voice: number }[];
    this.items = rows.map(row => {
      const saved = JSON.parse(row.images);
      return { id: row.id, plainMessage: saved.plainMessage, callId: saved.callId, callReport: saved.callReport === true, clientMessageId: row.clientMessageId ?? undefined, text: row.text, images: saved.images ?? saved, files: saved.files ?? [], urgent: row.urgent === 1, voice: row.voice === 1, system: saved.system === true, delivering: false };
    });
    // In flight at load time means Secretary died after handing these to a harness: they must not be sent again.
    const inFlight = new Set(rows.filter(row => row.in_flight).map(row => row.id));
    this.drop(this.items.filter(item => inFlight.has(item.id)), 'delivery_uncertain');
  }

  get newestId() { return this.items.reduce((max, item) => Math.max(max, item.id), 0); }
  get length() { return this.items.length; }
  private visible(item: Message) {
    return !item.system || this.launchFailures(item) !== 0;
  }

  list() {
    return this.items.filter(item => this.visible(item)).map(({ speechTarget, callReport, delivering, ...item }) =>
      ({...item, ...chatReport(item, item.text), delivering:delivering === true, ...(item.system ? {text:'Продолжить прерванную работу'} : {})}));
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

  release(batch: Message[]) {
    let changed = false;
    for (const item of batch) if (this.items.includes(item) && item.delivering) { item.delivering = false; changed = true; }
    if (changed) this.publishQueue();
  }

  launchFailures(item: Message) {
    const row = this.db.query('SELECT launch_failures FROM pending_messages WHERE id = ?').get(item.id) as {launch_failures: number | null};
    return row.launch_failures;
  }

  recordFailure(batch: Message[], transient: boolean) {
    return this.db.transaction(() => {
      let next = Infinity;
      for (const item of batch) {
        const attempts = Math.max(0, this.launchFailures(item) ?? 0) + 1;
        this.db.query('UPDATE pending_messages SET launch_failures = ? WHERE id = ?').run(transient ? attempts : -1, item.id);
        next = Math.min(next, attempts);
      }
      return next;
    })();
  }

  // Urgent messages stand before ordinary ones, each group in arrival order.
  add(text: string, images: Image[], urgent: boolean, voice = false, speechTarget?: SpeechTarget, files: FileAttachment[] = [], { plainMessage, system = false, callReport = false, commit, clientMessageId, callId }: { plainMessage?: boolean; callId?: string; system?: boolean; callReport?: boolean; commit?: (id: number) => void; clientMessageId?: string } = {}) {
    const saved = this.db.transaction(() => {
      const row = this.db.query('INSERT INTO pending_messages (session_id, urgent, text, images, voice, launch_failures) VALUES (?, ?, ?, ?, ?, 0)').run(this.sessionId, urgent ? 1 : 0, text, JSON.stringify({images, files, plainMessage, system, callReport, callId}), voice ? 1 : 0);
      commit?.(Number(row.lastInsertRowid));
      return row;
    })();
    const item: Message = { id: Number(saved.lastInsertRowid), plainMessage, callId, clientMessageId, text, images, files, urgent, voice, speechTarget, system, callReport, delivering: false };
    this.items.splice(urgent ? this.items.filter(m => m.urgent).length : this.items.length, 0, item);
    return item;
  }

  private waiting(id: unknown, active: Message[]) {
    const item = this.items.find(item => item.id === id && this.visible(item) && !active.includes(item));
    if (!item) throw new Error('Сообщение уже отправляется или отсутствует в очереди');
    return item;
  }

  cancel(id: unknown, active: Message[]) {
    this.resolve([this.waiting(id, active)], item => ({ type: 'cancelled', byOwner: true, text: item.text, images: item.images, files: item.files }));
  }

  promote(id: unknown, active: Message[]) {
    const item = this.waiting(id, active);
    this.db.query('UPDATE pending_messages SET urgent = 1, launch_failures = 0 WHERE id = ?').run(item.id);
    item.urgent = true;
    this.items.sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.id - b.id);
  }

  peek() {
    const first = this.items[0];
    if (!first?.urgent || first.callReport) return this.items.slice(0, 1);
    // A single answer goes to TTS for the whole batch. Keep text (including reports) separate.
    const boundary = this.items.findIndex(item =>
      item.callReport || !item.urgent || item.voice !== first.voice || item.callId !== first.callId);
    return this.items.slice(0, boundary < 0 ? this.items.length : boundary);
  }

  inFlight(batch: Message[]) {
    this.db.transaction(() => { for (const item of batch) this.db.query('UPDATE pending_messages SET in_flight = 1 WHERE id = ?').run(item.id); })();
  }

  accept(batch: Message[], commit: () => void) {
    this.resolve(batch, item => ({ type: item.system ? 'system' : 'user', callId: item.callId, cascade: item.callId ? true : undefined, message: { role: 'user', content: item.text }, images: item.images, files: item.files }), { commit });
  }

  drop(batch: Message[], outcome: Unsent | ((item: Message) => Unsent), afterCommit?: (() => void)[]) {
    const outcomeOf = typeof outcome === 'function' ? outcome : () => outcome;
    return this.resolve(batch, item => ({ type: item.system ? 'system' : outcomeOf(item), text: item.text, images: item.images, files: item.files }), { afterCommit });
  }

  dropAll(outcome: (item: Message) => Unsent, afterCommit: (() => void)[]) {
    this.drop(this.items, outcome, afterCommit);
  }

  // The Session is being deleted together with its history: no events.
  discard() {
    this.db.query('DELETE FROM pending_messages WHERE session_id = ?').run(this.sessionId);
    this.items = [];
  }

  private resolve(batch: Message[], eventOf: (item: Message) => object, { commit, afterCommit }: { commit?: () => void; afterCommit?: (() => void)[] } = {}) {
    const live = batch.filter(item => this.items.includes(item));
    if (!live.length) return 0;
    const events = live.map(item => ({ ...eventOf(item), plainMessage: item.plainMessage, queueId: item.id, clientMessageId: item.clientMessageId }));
    const time = new Date().toISOString();
    const cursors: number[] = [];
    this.db.transaction(() => {
      live.forEach((item, i) => {
        cursors.push(writeEvent(this.db, this.sessionId, events[i], time));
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
