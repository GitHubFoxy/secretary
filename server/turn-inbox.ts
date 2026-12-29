import { harnessTiming, type Steer } from './harness';
import { ReportRoute, type Message, type MessageQueue } from './queue';

// Owned by one turn. Only items received during that turn may use its live channel.
// All others stay durable for the next turn, including messages restored on startup.
export class TurnInbox {
  private waiting = new Set<Message>();
  private channel?: Steer;
  private sending?: Promise<void>;
  private closed = false;
  dispatched?: Message;
  acceptedOwner?: Message;
  latest?: number;
  ownerClarified = false;

  constructor(private queue: MessageQueue, private route: ReportRoute, private turnId?:number) {}

  offer(item: Message) {
    if (this.closed) return;
    // Worker reports can join a delegated turn, but never a private voice turn.
    if (item.route !== this.route && (item.plainMessage || this.route === ReportRoute.IndependentVoice)) return;
    this.waiting.add(item);
    this.pump();
  }

  bind(channel: Steer | null) {
    if (!channel) this.closed = true;
    else this.channel = channel;
    this.pump();
  }

  async close() {
    this.closed = true;
    await this.sending;
  }

  pump() {
    if (this.closed || !this.channel || this.sending) return;
    const item = this.queue.peekWaiting(this.waiting);
    if (!item) return;
    const channel = this.channel;
    this.sending = Promise.resolve().then(async () => {
      // A higher priority waiting item may have arrived since pump was scheduled.
      if (this.closed || this.queue.peekWaiting(this.waiting) !== item) return;
      this.waiting.delete(item);
      this.queue.begin([item]);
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
        const reply = channel(item.text, () => {
          if (this.closed || !this.queue.has(item) || this.channel !== channel || this.dispatched)
            throw new Error('Ход уже завершён');
          this.queue.inFlight([item]);
          this.dispatched = item;
        }, item.ownerInput ? late : undefined);
        result = await Promise.race([deadline, reply.then(status => {
          if (expired && status === 'accepted') late();
          return status;
        })]);
      } catch {
        if (this.dispatched) {
          this.queue.uncertain(item);
          expired = true;
          this.closed = true;
          return;
        }
      } finally {
        clearTimeout(timer);
      }
      if (!this.queue.has(item)) return;
      if (result === 'accepted' && this.dispatched) {
        this.queue.accept([item], () => {}, this.turnId);
        if (item.plainMessage) this.latest = item.id;
        if (item.ownerInput) this.ownerClarified = true;
        if (item.plainMessage && !item.callId && !item.voice) this.acceptedOwner = item;
      } else {
        // Only a definitive refusal can undo the dispatch marker.
        this.closed = true;
        this.queue.notSent(item);
      }
    }).catch(error => {
      // A failed receipt write must not send an accepted instruction a second time.
      this.closed = true;
      if (this.queue.has(item) && this.dispatched) this.queue.uncertain(item);
      console.error('Steer receipt failed', error);
    }).finally(() => {
      this.dispatched = undefined;
      this.sending = undefined;
      this.pump();
    });
  }
}
