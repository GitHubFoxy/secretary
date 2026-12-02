import { readJsonLines } from './harness';

// Owns request correlation and the lifetime of every pending request on a JSON-RPC stream.
// Protocol-specific notifications and server requests remain with the caller.
export function jsonRpc(stream: ReadableStream<Uint8Array>, send: (message: object) => void, onMessage: (message: any) => void = () => {}) {
  let id = 0;
  let closed: Error | undefined;
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  const done = readJsonLines(stream, message => {
    if (message.method || message.id === undefined) { onMessage(message); return; }
    const waiter = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) waiter?.reject(new Error(message.error.message ?? 'JSON-RPC error'));
    else waiter?.resolve(message.result);
  }).then(() => new Error('JSON-RPC stream closed'), error => error instanceof Error ? error : new Error(String(error)))
    .then(error => {
      closed = error;
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
      return error;
    });
  function request(method: string, params: object): Promise<any> {
    if (closed) return Promise.reject(closed);
    return new Promise((resolve, reject) => {
      const requestId = ++id;
      pending.set(requestId, { resolve, reject });
      try { send({ jsonrpc: '2.0', id: requestId, method, params }); }
      catch (error) { pending.delete(requestId); reject(error); }
    });
  }
  return { request, done };
}
