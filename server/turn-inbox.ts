import { filePath } from './files';
import { harnessTiming, type Steer } from './harness';
import { ReportRoute, type Message, type MessageQueue } from './queue';

export function harnessText(items: Message[]) {
  return items.map(item => [item.text, ...item.files.map(file =>
    `Файл: ${filePath(file)} (${file.name}, ${file.size} байт)`)].filter(Boolean).join('\n')).filter(Boolean).join('\n\n');
}

// Owned by one turn. Only items received during that turn may use its live channel.
// All others stay durable for the next turn, including messages restored on startup.
export class TurnInbox {
  private waiting = new Set<Message>();
  private channel?: Steer;
  private supportsImages = false;
  private sending?: Promise<void>;
  private closed = false;
  dispatched?: Message[];
  acceptedOwner?: Message;
  private acceptedIds = new Set<string>();

  recordAccepted(items: Message[]) {
    for (const item of items) {
      if (item.plainMessage && !item.system && !item.voice && !item.callId && !item.isolated && item.clientMessageId)
        this.acceptedIds.add(item.clientMessageId);
    }
  }

  get ownerMessageIds() { return [...this.acceptedIds]; }
  latest?: number;
  ownerClarified = false;

  constructor(private queue: MessageQueue, private route: ReportRoute, private turnId?:number) {}

  private compatible(item: Message) {
    return this.queue.canSteer(item, this.turnId, this.latest);
  }

  offer(item: Message) {
    if (this.closed || !this.compatible(item)) return;
    // Only non-private parent reports can cross into a delegated turn.
    if (item.route !== this.route && (item.plainMessage || item.route !== ReportRoute.Parent || this.route !== ReportRoute.Secretary)) return;
    this.waiting.add(item);
    this.pump();
  }

  bind(channel: Steer | null, supportsImages = false) {
    this.supportsImages = supportsImages;
    // Node can announce another sender for the same accepted turn.
    this.channel = channel ?? undefined;
    this.pump();
  }

  seal() {
    this.closed = true;
  }

  async close() {
    this.seal();
    await this.sending;
  }

  pump() {
    if (this.closed || !this.channel || this.sending) return;
    const item = this.queue.peekWaiting(this.waiting, this.route);
    if (!item || (item.images.length && !this.supportsImages)) return;
    const channel = this.channel;
    let batch: Message[] = [];
    this.sending = Promise.resolve().then(async () => {
      // A higher priority waiting item may have arrived since pump was scheduled.
      if (this.closed || this.channel !== channel || this.queue.peekWaiting(this.waiting, this.route) !== item) return;
      batch = this.queue.steerBatch(item, this.waiting);
      for (const message of batch) this.waiting.delete(message);
      this.queue.begin(batch);
      let result: 'accepted' | 'rejected' | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let expired = false;
      const late = () => {
        try { this.queue.confirmLateSteer(item); }
        catch (error) { console.error('Late steer receipt failed', error); }
      };
      try {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Нет подтверждения уточнения')), harnessTiming.remoteSteerDeadlineMs);
        });
        const reply = channel(harnessText(batch), () => {
          if (this.closed || !batch.every(message => this.queue.has(message)) || this.channel !== channel || this.dispatched)
            throw new Error('Ход уже завершён');
          // Ownership, cancellation or the active request may change while waiting for the channel.
          if (!this.compatible(item)) throw new Error('Поручение больше не относится к этому ходу');
          this.queue.inFlight(batch);
          this.dispatched = batch;
        }, item.ownerInput || item.ownerPriority ? late : undefined, item.images);
        result = await Promise.race([deadline, reply.then(status => {
          if (expired && status === 'accepted') late();
          return status;
        })]);
      } catch {
        if (this.dispatched) {
          this.queue.uncertain(batch);
          expired = true;
          this.closed = true;
          return;
        }
      } finally {
        clearTimeout(timer);
      }
      if (!batch.every(message => this.queue.has(message))) {
        // Stop may have persisted delivery_uncertain while the ACK was in flight.
        if (result === 'accepted' && this.dispatched) late();
        return;
      }
      if (result === 'accepted' && this.dispatched) {
        this.queue.accept(batch, () => {}, this.turnId);
        this.recordAccepted(batch);
        if (item.plainMessage) this.latest = item.id;
        if (item.ownerInput) this.ownerClarified = true;
        if (item.plainMessage && !item.callId && !item.voice) this.acceptedOwner = item;
      } else {
        // Only a definitive refusal can undo the dispatch marker.
        this.closed = true;
        this.queue.notSent(batch);
      }
    }).catch(error => {
      // A failed receipt write must not send an accepted instruction a second time.
      this.closed = true;
      if (this.dispatched) this.queue.uncertain(batch);
      console.error('Steer receipt failed', error);
    }).finally(() => {
      this.dispatched = undefined;
      this.sending = undefined;
      this.pump();
    });
  }
}
