import { choice, expect, host, test } from '@anomaly/tear/mbt';
import { openDatabase } from './database';
import { MessageQueue } from './queue';

type Action = 'enqueue' | 'dispatch' | 'reload';
type Store = { db: ReturnType<typeof openDatabase>; queue: MessageQueue; nextId: number };
type Snapshot = { pending: string[]; uncertain: string[] };
type Model = { enqueued: string[]; dispatched: string[]; recovered: string[] };

const sessionId = 1;
const openQueue = (db: Store['db']) => new MessageQueue(db, sessionId, () => {});

const queue = host<Store, Action, string[], Snapshot>({
  open() {
    const db = openDatabase(':memory:');
    return { db, queue: openQueue(db), nextId: 1 };
  },
  act(store, action) {
    switch (action) {
      case 'enqueue':
        store.queue.add(String(store.nextId++), [], false);
        return [];
      case 'dispatch': {
        const batch = store.queue.peek();
        store.queue.inFlight(batch);
        return batch.map(message => message.text);
      }
      case 'reload':
        store.queue = openQueue(store.db);
        return [];
    }
  },
  observe({ db, queue }) {
    const events = db.query('SELECT json FROM events WHERE session_id = ?')
      .all(sessionId) as { json: string }[];
    return {
      pending: queue.list().map(message => message.text),
      uncertain: events.map(row => JSON.parse(row.json))
        .filter(event => event.type === 'delivery_uncertain')
        .map(event => event.text),
    };
  },
  close: ({ db }) => db.close(),
});

export default test<Action, Model, { queue: typeof queue }>({
  id: 'secretary-queue-recovery',
  maxSteps: 10,
  hosts: { queue },
  state: () => ({ enqueued: [], dispatched: [], recovered: [] }),
  choices: () => [choice<Action>('enqueue'), choice<Action>('dispatch'), choice<Action>('reload')],
  act(w, action) {
    if (action === 'enqueue') w.state.enqueued.push(String(w.state.enqueued.length + 1));
    if (action === 'reload') w.state.recovered = [...new Set(w.state.dispatched)].sort();
    w.hosts.queue.send(action);
  },
  reply(w, sent, reply) {
    if (sent.action === 'dispatch') {
      w.state.dispatched.push(...(reply as string[]));
    }
  },
  check(w) {
    const { pending, uncertain } = w.snapshots.queue;
    expect(uncertain.toSorted(), 'dispatched-messages-resolve-on-reload')
      .toEqual(w.state.recovered);
    expect([...pending, ...uncertain].sort(), 'each-message-is-accounted-for-once')
      .toEqual(w.state.enqueued.toSorted());
  },
});
