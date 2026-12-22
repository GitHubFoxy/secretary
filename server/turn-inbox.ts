import { harnessTiming, type Steer } from './harness';
import type { Message, MessageQueue } from './queue';

// Owned by one turn. Only items received during that turn may use its live channel.
// All others stay durable for the next turn, including messages restored on startup.
export class TurnInbox {
  private waiting: Message[] = [];
  private channel?: Steer;
  private sending?: Promise<void>;
  private closed = false;
  dispatched?: Message;

  constructor(private queue: MessageQueue, private delegated: boolean) {}

  offer(item: Message) {
    if (this.closed || (item.plainMessage && !!item.delegated !== this.delegated)) return;
    this.waiting.push(item);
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

  private pump() {
    if (this.closed || !this.channel || this.sending) return;
    const item = this.waiting.shift();
    if (!item) return;
    const channel = this.channel;
    this.sending = Promise.resolve().then(async () => {
      // A steer left over from an earlier turn must go first.
      if (this.closed || item.urgent || this.queue.peek('steer')[0] !== item) return;
      this.queue.begin([item]);
      let result: 'accepted' | 'rejected' | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Нет подтверждения уточнения')), harnessTiming.remoteSteerDeadlineMs);
        });
        result = await Promise.race([deadline, channel(item.text, () => {
          if (this.closed || !this.queue.has(item) || this.channel !== channel || this.dispatched)
            throw new Error('Ход уже завершён');
          this.queue.inFlight([item]);
          this.dispatched = item;
        })]);
      } catch {
        if (this.dispatched) {
          this.queue.uncertain(item);
          this.closed = true;
          return;
        }
      } finally {
        clearTimeout(timer);
      }
      if (!this.queue.has(item)) return;
      if (result === 'accepted' && this.dispatched) {
        // An injected report continues the active route on recovery. A queued report stays independent.
        item.delegated = this.delegated;
        this.queue.accept([item], () => {});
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
