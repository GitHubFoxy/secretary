import { readJsonLines } from './harness';

type RpcOptions = {
  outputClosed?: AbortSignal;
  onMessage?: (message: any) => void;
  errorMessage?: (error: any) => string;
  onEof?: () => Error | Promise<Error>;
};

// Owns request correlation and the lifetime of every pending request on a JSON-RPC stream.
// Protocol-specific notifications and server requests remain with the caller.
export function jsonRpc(stream: ReadableStream<Uint8Array>, send: (message: object) => void, {
  outputClosed, onMessage = () => {}, errorMessage = error => error.message ?? 'JSON-RPC error',
  onEof = () => new Error('JSON-RPC stream closed'),
}: RpcOptions = {}) {
  let id = 0;
  let closed: Error | undefined;
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; accepted?: (result: any) => void }>();
  const done = readJsonLines(stream, message => {
    if (message.method || message.id === undefined) { onMessage(message); return; }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    if (message.error) waiter.reject(new Error(errorMessage(message.error), { cause: message.error }));
    else {
      // The next notification may be in the same chunk. Persist acceptance before processing it.
      waiter.accepted?.(message.result);
      waiter.resolve(message.result);
    }
    pending.delete(message.id);
  }, outputClosed).then(onEof)
    .catch(error => error instanceof Error ? error : new Error(String(error)))
    .then(error => {
      closed = error;
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
      return error;
    });
  function request(method: string, params: unknown, accepted?: (result: any) => void): Promise<any> {
    if (closed) return Promise.reject(closed);
    return new Promise((resolve, reject) => {
      const requestId = ++id;
      pending.set(requestId, { resolve, reject, accepted });
      try { send({ jsonrpc: '2.0', id: requestId, method, params }); }
      catch (error) { pending.delete(requestId); reject(error); }
    });
  }
  return { request, done };
}
